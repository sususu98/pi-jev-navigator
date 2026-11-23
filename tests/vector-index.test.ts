import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { JevNavigator } from '../src/index.ts';
import { closeAllDigupWorkers, HermesVectorIndex, type VectorIndexLike } from '../src/memory/vector-index.ts';
import type { JevNavigatorConfig } from '../src/types.ts';
import { makeHermesDatabase } from './memory-support.ts';
import { put, responseFor } from './support.ts';

let base: string, home: string, root: string;
beforeEach(() => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), 'jev-vector-'));
  home = path.join(base, 'home'); root = path.join(base, 'repo');
  fs.mkdirSync(home); fs.mkdirSync(root);
  put(path.join(home, '.pi/agent/secrets/embedding.key'), 'TEST_EMBED_KEY');
});
afterEach(() => {
  closeAllDigupWorkers();
  fs.rmSync(base, { recursive: true, force: true });
});

const config = (extra: JevNavigatorConfig = {}): JevNavigatorConfig => ({
  embeddingEndpoint: 'http://embed.invalid/v1/embeddings', ...extra,
});
const dbDir = () => path.join(home, '.pi/agent/jev-index/lancedb');
const unitVector = () => Array.from({ length: 768 }, (_, i) => (i === 0 ? 1 : 0));

const embedTransport = (override?: (body: any) => any): typeof fetch => (async (_url, init) => {
  const body = JSON.parse(String(init?.body));
  const reply = override?.(body) ?? { model: 'unsloth/embeddinggemma-2-GGUF' };
  return Response.json({
    model: reply.model,
    data: (body.input as string[]).map((_, index) => ({ index, embedding: reply.embedding ?? unitVector() })),
  });
}) as typeof fetch;

describe('vector index sync', () => {
  it('adds new rows, removes deleted rows and re-embeds changed content incrementally', async () => {
    const file = makeHermesDatabase(home, [
      { content: 'Orchid capsule rule', project: 'repo' },
      { content: `Long rule ${'body '.repeat(400)}`, project: null }, // >1500 chars -> 2 chunks
      { content: 'Foreign rule', project: 'other' },
    ]);
    const index = new HermesVectorIndex(home, embedTransport());
    const first = await index.sync(root, config());
    expect(first.status).toBe('ready');
    expect(first.added).toBe(4); // 1 + 2 chunks + 1
    expect(first.deleted).toBe(0);
    expect(index.chunkCount()).toBe(4);

    const second = await index.sync(root, config());
    expect(second.status).toBe('ready');
    expect(second.added).toBe(0);
    expect(second.deleted).toBe(0);

    const db = new DatabaseSync(file);
    db.exec(`UPDATE memories SET content='Orchid capsule rewritten' WHERE id=1;
      DELETE FROM memories WHERE id=2;
      INSERT INTO memories VALUES(9,'repo','memory','insight','Brand new rule','2026-10-01','2026-10-01');`);
    db.close();
    const third = await index.sync(root, config());
    expect(third.status).toBe('ready');
    expect(third.deleted).toBe(3); // rewritten row's chunk + both long-rule chunks
    expect(third.added).toBe(2);   // rewritten chunk + new row
    expect(index.chunkCount()).toBe(3);

    const lancedb = await import('@lancedb/lancedb');
    const table = await (await lancedb.connect(dbDir())).openTable('hermes_memories_v1');
    const rows = await table.query().select(['id']).toArray() as Array<{ id: string }>;
    expect(rows.map(row => row.id).sort()).toEqual(['hermes_1#0', 'hermes_3#0', 'hermes_9#0']);

    // Project attribution migration without content change must also trigger re-sync
    const dbProj = new DatabaseSync(file);
    dbProj.exec("UPDATE memories SET project='repo' WHERE id=3;");
    dbProj.close();
    const fourth = await index.sync(root, config());
    expect(fourth.status).toBe('ready');
    expect(fourth.deleted).toBe(1);
    expect(fourth.added).toBe(1);
    const updatedRows = await (await (await import('@lancedb/lancedb')).connect(dbDir())).openTable('hermes_memories_v1');
    const row3 = (await updatedRows.query().where("id = 'hermes_3#0'").select(['project']).toArray() as Array<{ project: string | null }>)[0];
    expect(row3?.project).toBe('repo');

    // Persisted .sync-state.json makes lastSync/chunkCount visible to fresh cross-process instances
    const crossProcess = new HermesVectorIndex(home, embedTransport());
    expect(crossProcess.chunkCount()).toBeUndefined();
    expect(crossProcess.chunkCount(root)).toBe(3);
    expect(crossProcess.lastSyncResult(root)?.status).toBe('ready');
  });

  it('rebuilds the LanceDB table cleanly when embeddingDims changes', async () => {
    makeHermesDatabase(home, [{ content: 'Dimension migration rule', project: 'repo' }]);
    const idx1 = new HermesVectorIndex(home, embedTransport());
    expect((await idx1.sync(root, config({ embeddingDims: 768 }))).status).toBe('ready');

    const vec512 = Array.from({ length: 512 }, (_, i) => (i === 0 ? 1 : 0));
    const idx2 = new HermesVectorIndex(home, embedTransport(() => ({ model: 'unsloth/embeddinggemma-2-GGUF', embedding: vec512 })));
    const migrated = await idx2.sync(root, config({ embeddingDims: 512 }));
    expect(migrated.status).toBe('ready');
    expect(migrated.added).toBe(1);
    expect(idx2.chunkCount()).toBe(1);
  });

  it('reports busy while another sync holds the lock and ignores a stale lock', async () => {
    makeHermesDatabase(home, [{ content: 'Orchid capsule rule' }]);
    const index = new HermesVectorIndex(home, embedTransport());
    fs.mkdirSync(dbDir(), { recursive: true });
    const lock = path.join(dbDir(), '.sync.lock');
    fs.writeFileSync(lock, '');
    expect((await index.sync(root, config())).status).toBe('busy');
    const stale = new Date(Date.now() - 11 * 60_000);
    fs.utimesSync(lock, stale, stale);
    expect((await index.sync(root, config())).status).toBe('ready');
    expect(fs.existsSync(lock)).toBe(false); // released
  });

  it('never wipes the index when the source read is missing, broken or empty', async () => {
    const file = makeHermesDatabase(home, [
      { content: 'Orchid capsule rule', project: 'repo' },
      { content: 'Global rule', project: null },
    ]);
    const index = new HermesVectorIndex(home, embedTransport());
    expect((await index.sync(root, config())).status).toBe('ready');
    expect(index.chunkCount()).toBe(2);
    const lancedb = await import('@lancedb/lancedb');
    const rowCount = async () =>
      (await (await lancedb.connect(dbDir())).openTable('hermes_memories_v1')).countRows();

    const moved = `${file}.moved`;
    fs.renameSync(file, moved);
    const missing = await index.sync(root, config());
    expect(missing.status).toBe('unavailable');
    expect(missing.added + missing.deleted).toBe(0);
    expect(await rowCount()).toBe(2);

    fs.renameSync(moved, file);
    let db = new DatabaseSync(file);
    db.exec('DROP TABLE memories'); db.close();
    const unreadable = await index.sync(root, config());
    expect(unreadable.status).toBe('unavailable');
    expect(await rowCount()).toBe(2);

    db = new DatabaseSync(file);
    db.exec(`CREATE TABLE memories (id INTEGER PRIMARY KEY, project TEXT, target TEXT,
      category TEXT, content TEXT, created TEXT, last_referenced TEXT)`);
    db.close();
    const empty = await index.sync(root, config());
    expect(empty.status).toBe('unavailable');
    expect(await rowCount()).toBe(2);
  });

  it('is a no-op when disabled, endpoint-less or key-less', async () => {
    const index = new HermesVectorIndex(home, embedTransport());
    expect((await index.sync(root, config({ enableVectorRecall: false }))).status).toBe('disabled');
    expect((await index.sync(root, config({ embeddingEndpoint: ' ' }))).status).toBe('disabled');
    fs.rmSync(path.join(home, '.pi/agent/secrets/embedding.key'));
    expect((await index.sync(root, config())).status).toBe('disabled');
  });
});

describe('embedding client and vector search', () => {
  const indexed = async () => {
    makeHermesDatabase(home, [
      { content: 'Orchid capsule rule', project: 'repo' },
      { content: 'Global rule', project: null },
      { content: 'Foreign rule', project: 'other' },
    ]);
    await new HermesVectorIndex(home, embedTransport()).sync(root, config());
  };

  it('rejects model mismatches, wrong dimensions, NaN and unnormalized vectors', async () => {
    await indexed();
    const search = (t: typeof fetch) => new HermesVectorIndex(home, t).search('query', root, config());
    expect((await search(embedTransport(() => ({ model: 'bge-small-en-v1.5' })))).status).toBe('model_mismatch');
    expect((await search(embedTransport(() => ({ model: 'unsloth/embeddinggemma-2-GGUF', embedding: [1, 0, 0] })))).status).toBe('error');
    expect((await search(embedTransport(() => ({ model: 'unsloth/embeddinggemma-2-GGUF',
      embedding: Array.from({ length: 768 }, () => Number.NaN) })))).status).toBe('error');
    expect((await search(embedTransport(() => ({ model: 'unsloth/embeddinggemma-2-GGUF',
      embedding: Array.from({ length: 768 }, () => 1) })))).status).toBe('error'); // norm >> 1
    expect((await search((async () => Response.json({ not: 'embeddings' })) as typeof fetch)).status).toBe('model_mismatch');
  });

  it('times out inside the configured budget and propagates caller aborts', async () => {
    await indexed();
    const hanging = (async (_url, init) => new Promise<Response>((_, reject) => {
      const signal = init?.signal;
      if (signal?.aborted) { reject(signal.reason); return; }
      signal?.addEventListener('abort', () => reject(signal.reason));
    })) as typeof fetch;
    const started = Date.now();
    const timedOut = await new HermesVectorIndex(home, hanging).search('query', root, config({ embeddingTimeoutMs: 60 }));
    expect(timedOut.status).toBe('timeout');
    expect(Date.now() - started).toBeLessThan(160);

    let observed: AbortSignal | undefined;
    const probe = ((async (_url: string, init: RequestInit) => {
      observed = init.signal ?? undefined;
      return new Promise<Response>((_, reject) => {
        if (observed?.aborted) { reject(observed.reason); return; }
        observed?.addEventListener('abort', () => reject(observed!.reason));
      });
    }) as typeof fetch);
    const caller = new AbortController();
    caller.abort();
    const aborted = await new HermesVectorIndex(home, probe).search('query', root, config(), { signal: caller.signal });
    expect(aborted.status).not.toBe('ready');
    expect(observed?.aborted).toBe(true);
  });

  it('never sends secrets or raw secret patterns to the embedding endpoint', async () => {
    const secret = 'sk-abc123def456ghi789';
    makeHermesDatabase(home, [{ content: `remember the key ${secret} verbatim` }]);
    const bodies: string[] = [];
    const transport = (async (_url, init) => {
      bodies.push(String(init?.body));
      const body = JSON.parse(bodies.at(-1)!);
      return Response.json({ model: body.model, data: body.input.map((_: string, index: number) => ({ index, embedding: unitVector() })) });
    }) as typeof fetch;
    const index = new HermesVectorIndex(home, transport);
    expect((await index.sync(root, config())).status).toBe('ready');
    await index.search(`what about ${secret}?`, root, config());
    expect(bodies.length).toBeGreaterThan(0);
    expect(bodies.join('')).not.toContain(secret);
    expect(bodies.join('')).toContain('[REDACTED]');
  });

  it('returns ranked hermes ids inside scope and unavailable without an index', async () => {
    await indexed();
    const index = new HermesVectorIndex(home, embedTransport());
    const result = await index.search('Orchid capsule', root, config());
    expect(result.status).toBe('ready');
    expect(result.latencyMs).toBeGreaterThanOrEqual(0);
    expect(result.ids.length).toBeLessThanOrEqual(40);
    for (const id of result.ids) expect(id).toMatch(/^hermes_\d+$/);
    expect(result.ids).toContain('hermes_1');
    expect(result.ids).toContain('hermes_2');
    expect(result.ids).toContain('hermes_3'); // cross-project memories also recalled

    const fresh = new HermesVectorIndex(home, embedTransport());
    const emptyHome = fs.mkdtempSync(path.join(os.tmpdir(), 'jev-vector-empty-'));
    try {
      fs.mkdirSync(path.join(emptyHome, 'home'));
      put(path.join(emptyHome, 'home/.pi/agent/secrets/embedding.key'), 'K');
      const missing = await new HermesVectorIndex(path.join(emptyHome, 'home'), embedTransport())
        .search('query', root, config());
      expect(missing.status).toBe('unavailable');
      expect(missing.ids).toEqual([]);
      expect(fresh.chunkCount()).toBeUndefined();
    } finally { fs.rmSync(emptyHome, { recursive: true, force: true }); }
  });
});

describe('evaluatePrompt vector fail-open', () => {
  const fakeIndex = (search: VectorIndexLike['search']): VectorIndexLike => ({
    search,
    sync: async () => ({ status: 'ready', added: 0, deleted: 0, chunks: 0, latencyMs: 0, finishedAt: '' }),
    lastSyncResult: () => undefined,
    chunkCount: () => 0,
  });
  const vectorConfig = config({ apiKey: 'FAKE_JEV', enableSkills: false, enableSubsystems: false, logDecisions: false });

  it('still routes from lexical candidates when vector search times out', async () => {
    makeHermesDatabase(home, [{ content: 'Orchid capsule complete constraint', project: 'repo' }]);
    const nav = new JevNavigator(root, vectorConfig, home, (async (_url, init) =>
      Response.json(responseFor(JSON.parse(String(init?.body))))) as typeof fetch,
      fakeIndex(async () => ({ status: 'timeout', ids: [], latencyMs: 300 })));
    const decision = await nav.evaluatePrompt('Orchid capsule');
    expect(decision?.bypassed).not.toBe(true);
    expect(decision?.memoryRetrieval?.candidates).toBe(1);
    expect(decision?.memoryRetrieval?.vector).toEqual({ status: 'timeout', latencyMs: 300, hits: 0, fused: 0 });
  });

  it('fuses ready vector ids and composes short prompts with earlier context', async () => {
    makeHermesDatabase(home, [
      { content: 'unrelated note without matching terms', project: 'repo' },
      { content: 'Orchid capsule rule', project: 'repo' },
    ]);
    const queries: string[] = [];
    const nav = new JevNavigator(root, vectorConfig, home, (async (_url, init) =>
      Response.json(responseFor(JSON.parse(String(init?.body))))) as typeof fetch,
      fakeIndex(async (query: string) => {
        queries.push(query);
        return { status: 'ready', ids: ['hermes_1'], latencyMs: 4 };
      }));
    const decision = await nav.evaluatePrompt('继续', [], undefined,
      { recentContext: [{ role: 'user', text: 'Earlier substantial request' }] });
    expect(queries).toEqual(['Earlier substantial request / 继续']);
    expect(decision?.memoryRetrieval?.vector).toEqual({ status: 'ready', latencyMs: 4, hits: 1, fused: 1, selected: 0 });
    expect(decision?.memoryRetrieval?.candidateIds).toContain('hermes_1');

    // When Jev selects a vector-recalled memory (noul >= 0.75), vector.selected counts it.
    const navSelected = new JevNavigator(root, vectorConfig, home, (async (_url, init) => {
      const req = JSON.parse(String(init?.body));
      const resp = responseFor(req);
      for (const qid of Object.keys(resp.answers)) {
        if (qid.startsWith('q5_memory_')) resp.answers[qid] = { type: 'noul', noul: 0.92 };
      }
      return Response.json(resp);
    }) as typeof fetch, fakeIndex(async () => ({ status: 'ready', ids: ['hermes_1'], latencyMs: 5 })));
    const selDecision = await navSelected.evaluatePrompt('Orchid capsule');
    expect(selDecision?.memoryRetrieval?.vector?.selected).toBe(1);
  });

  it('throttles background sync triggers per navigator', async () => {
    let syncs = 0;
    const nav = new JevNavigator(root, vectorConfig, home, (async () => Response.json(responseFor({ questions: {} }))) as typeof fetch,
      { ...fakeIndex(async () => ({ status: 'ready', ids: [], latencyMs: 0 })),
        sync: async () => { syncs++; return { status: 'ready' as const, added: 0, deleted: 0, chunks: 0, latencyMs: 0, finishedAt: '' }; } });
    nav.syncVectorIndex();
    nav.syncVectorIndex({ minIntervalMs: 600_000 }); // inside the throttle window
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(syncs).toBe(1);
    const disabled = new JevNavigator(root, { ...vectorConfig, embeddingEndpoint: undefined }, home,
      (async () => Response.json(responseFor({ questions: {} }))) as typeof fetch,
      fakeIndex(async () => ({ status: 'ready', ids: [], latencyMs: 0 })));
    disabled.syncVectorIndex();
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(syncs).toBe(1); // no endpoint -> never calls through
  });
});

describe('digup worker --text-only local embedding integration', () => {
  const makeFakeDigupBinary = (options: {
    model?: string;
    dim?: number;
    delayMs?: number;
    recordFile?: string;
  } = {}): string => {
    const scriptPath = path.join(base, `fake-digup-${Math.random().toString(36).slice(2)}.mjs`);
    const model = options.model ?? 'google/embeddinggemma-2';
    const dim = options.dim ?? 768;
    const delayMs = options.delayMs ?? 0;
    const recordFile = options.recordFile ?? '';
    const script = `#!/usr/bin/env bun
import * as fs from 'node:fs';
import * as readline from 'node:readline';

const args = process.argv.slice(2);
if (args[0] !== 'worker' || !args.includes('--text-only')) {
  process.stdout.write(JSON.stringify({ ready: false, error: 'unexpected args: ' + args.join(' ') }) + '\\n');
  process.exit(1);
}
const model = ${JSON.stringify(model)};
const dim = ${JSON.stringify(dim)};
const delayMs = ${JSON.stringify(delayMs)};
const recordFile = ${JSON.stringify(recordFile)};

process.stdout.write(JSON.stringify({
  ready: true,
  info: { model, revision: 'bfcd298', runtime: 'llama.cpp-vectors1', dtype: 'text-q8_0+mmproj-q8_0', dim, text_only: true, load_seconds: 0.01 },
}) + '\\n');

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
for await (const line of rl) {
  if (!line.trim()) continue;
  const req = JSON.parse(line);
  if (req.op === 'quit') {
    process.stdout.write(JSON.stringify({ id: req.id, ok: true }) + '\\n');
    process.exit(0);
  }
  if (recordFile) {
    fs.appendFileSync(recordFile, JSON.stringify(req.inputs) + '\\n');
  }
  if (delayMs > 0) await new Promise(r => setTimeout(r, delayMs));
  const count = (req.inputs ?? []).length;
  const floats = new Float32Array(count * dim);
  for (let i = 0; i < count; i++) floats[i * dim] = 1.0;
  const vectors = Buffer.from(floats.buffer).toString('base64');
  process.stdout.write(JSON.stringify({
    id: req.id, ok: true, dim, count, vectors, errors: Array.from({ length: count }, () => null),
  }) + '\\n');
}
`;
    fs.writeFileSync(scriptPath, script, { mode: 0o755 });
    return scriptPath;
  };

  it('syncs and searches via persistent digup worker without needing an API key file', async () => {
    fs.rmSync(path.join(home, '.pi/agent/secrets/embedding.key'), { force: true });
    const recordFile = path.join(base, 'digup-inputs.jsonl');
    const digupBin = makeFakeDigupBinary({ recordFile });
    const secret = 'sk-digupsecret123456789';
    makeHermesDatabase(home, [
      { content: `Orchid capsule rule with ${secret}`, project: 'repo' },
      { content: 'Foreign project rule', project: 'other' },
    ]);

    const index = new HermesVectorIndex(home);
    const digupConfig: JevNavigatorConfig = { embeddingEndpoint: digupBin };

    const syncRes = await index.sync(root, digupConfig);
    expect(syncRes.status).toBe('ready');
    expect(syncRes.added).toBe(2);

    const searchRes = await index.search(`Orchid query ${secret}`, root, digupConfig);
    expect(searchRes.status).toBe('ready');
    expect(searchRes.ids).toEqual(['hermes_1', 'hermes_2']);

    const recorded = fs.readFileSync(recordFile, 'utf8');
    expect(recorded).not.toContain(secret);
    expect(recorded).toContain('[REDACTED]');
  });

  it('detects model mismatch and respects per-request timeout on digup worker', async () => {
    fs.rmSync(path.join(home, '.pi/agent/secrets/embedding.key'), { force: true });
    makeHermesDatabase(home, [{ content: 'Orchid capsule rule', project: 'repo' }]);
    const validBin = makeFakeDigupBinary();
    const index = new HermesVectorIndex(home);
    expect((await index.sync(root, { embeddingEndpoint: validBin })).status).toBe('ready');

    const wrongModelBin = makeFakeDigupBinary({ model: 'unexpected/model-v1' });
    // This assertion tests model validation, not process startup timing; keep the
    // separate 40ms case below as the explicit deadline regression.
    const mismatch = await index.search('Orchid', root, { embeddingEndpoint: wrongModelBin, embeddingTimeoutMs: 2000 });
    expect(mismatch.status).toBe('model_mismatch');

    const slowBin = makeFakeDigupBinary({ delayMs: 250 });
    const timedOut = await index.search('Orchid', root, { embeddingEndpoint: slowBin, embeddingTimeoutMs: 40 });
    expect(timedOut.status).toBe('timeout');
  });
});

