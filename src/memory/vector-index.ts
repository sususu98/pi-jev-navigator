import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { resolveHermesScope } from './hermes-scope.js';
import { redactSecretPatterns, redactSensitive } from '../config/redact.js';
import { USER_AGENT } from '../version.js';
import type { JevNavigatorConfig } from '../types.js';

export type VectorStatus =
  'ready' | 'timeout' | 'error' | 'model_mismatch' | 'unavailable' | 'disabled' | 'busy';
export interface VectorSearchResult { status: VectorStatus; ids: string[]; latencyMs: number }
export interface VectorSyncResult {
  status: VectorStatus; added: number; deleted: number; chunks: number;
  latencyMs: number; finishedAt: string;
}

/** Narrow surface JevNavigator depends on; tests may inject an in-memory fake. */
export interface VectorIndexLike {
  search(queryText: string, projectRoot: string, config: JevNavigatorConfig,
    options?: { signal?: AbortSignal; secrets?: string[] }): Promise<VectorSearchResult>;
  sync(projectRoot: string, config: JevNavigatorConfig,
    options?: { signal?: AbortSignal; secrets?: string[] }): Promise<VectorSyncResult>;
  lastSyncResult(): VectorSyncResult | undefined;
  chunkCount(): number | undefined;
}

export const VECTOR_TABLE = 'hermes_memories_v1';
const DOC_PREFIX = 'title: none | text: ';
const QUERY_PREFIX = 'task: search result | query: ';
const CHUNK_SIZE = 1500;
const CHUNK_OVERLAP = 200;
const EMBED_BATCH = 16;
const EMBED_CONCURRENCY = 4;
const WRITE_BATCH = 512;
const SYNC_CHUNK_CAP = 4000;
const LOCK_MAX_AGE_MS = 600_000;
const SYNC_BATCH_TIMEOUT_MS = 30_000;
const DEFAULT_EMBEDDING_MODEL = 'unsloth/embeddinggemma-2-GGUF';
const DEFAULT_EMBEDDING_DIMS = 768;
const DEFAULT_EMBEDDING_TIMEOUT_MS = 300;
const DEFAULT_VECTOR_LIMIT = 40;

function expandHome(value: string, homeDir: string): string {
  if (value === '~') return homeDir;
  return /^~[/\\]/.test(value) ? path.join(homeDir, value.slice(2)) : value;
}

/** EMBEDDING_API_KEY is honored only for the real home directory; test homes read the key file. */
export function resolveEmbeddingKey(config: JevNavigatorConfig, homeDir = os.homedir()): string | undefined {
  if (homeDir === os.homedir()) {
    const env = process.env.EMBEDDING_API_KEY?.trim();
    if (env) return env;
  }
  const file = expandHome((config.embeddingKeyFile ?? '~/.pi/agent/secrets/embedding.key').trim(), homeDir);
  try {
    const key = fs.readFileSync(file, 'utf8').trim();
    return key || undefined;
  } catch { return undefined; }
}

/** Fixed 1500-char windows with 200-char overlap; derived index only, Hermes stays canonical. */
export function chunkMemoryContent(content: string): string[] {
  if (content.length <= CHUNK_SIZE) return [content];
  const chunks: string[] = [];
  const step = CHUNK_SIZE - CHUNK_OVERLAP;
  for (let start = 0; start < content.length; start += step) {
    chunks.push(content.slice(start, start + CHUNK_SIZE));
    if (start + CHUNK_SIZE >= content.length) break;
  }
  return chunks;
}

const sqlQuote = (value: string) => `'${value.replace(/'/g, "''")}'`;

interface EmbedResult { status: VectorStatus; vectors: Float32Array[] }

async function embedTexts(
  texts: string[],
  transport: typeof fetch,
  config: JevNavigatorConfig,
  apiKey: string,
  secrets: string[],
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<EmbedResult> {
  const model = config.embeddingModel ?? DEFAULT_EMBEDDING_MODEL;
  const dims = config.embeddingDims ?? DEFAULT_EMBEDDING_DIMS;
  const timeout = AbortSignal.timeout(timeoutMs);
  const wire = signal ? AbortSignal.any([signal, timeout]) : timeout;
  try {
    // Redaction happens before any text leaves the machine.
    const input = texts.map(text =>
      redactSensitive(redactSecretPatterns(text), secrets) as string);
    const response = await transport(config.embeddingEndpoint!.trim(), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${apiKey}`,
        'User-Agent': USER_AGENT,
      },
      body: JSON.stringify({ model, input }),
      signal: wire,
    });
    if (!response.ok) return { status: 'error', vectors: [] };
    const json = await response.json() as { model?: string; data?: Array<{ index: number; embedding: number[] }> };
    // Unsloth Studio silently falls back to a smaller model when Gemma unloads;
    // a mismatched vector must never be searched or written into the index.
    if (json.model !== model) return { status: 'model_mismatch', vectors: [] };
    if (!Array.isArray(json.data) || json.data.length !== input.length) return { status: 'error', vectors: [] };
    const vectors: Float32Array[] = new Array(json.data.length);
    for (const item of json.data) {
      const vector = item?.embedding;
      if (!Array.isArray(vector) || vector.length !== dims) return { status: 'error', vectors: [] };
      let norm = 0;
      for (const value of vector) {
        if (!Number.isFinite(value)) return { status: 'error', vectors: [] };
        norm += value * value;
      }
      norm = Math.sqrt(norm);
      if (norm < 0.98 || norm > 1.02) return { status: 'error', vectors: [] };
      vectors[item.index] = Float32Array.from(vector);
    }
    if (vectors.some(vector => vector === undefined)) return { status: 'error', vectors: [] };
    return { status: 'ready', vectors };
  } catch {
    return { status: timeout.aborted ? 'timeout' : 'error', vectors: [] };
  }
}

interface LanceDeps {
  lancedb: typeof import('@lancedb/lancedb');
  arrow: typeof import('apache-arrow');
}
type LanceTable = Awaited<ReturnType<import('@lancedb/lancedb').Connection['openTable']>>;

/** Jev-owned derived LanceDB index of Hermes memories. Never writes Hermes. */
export class HermesVectorIndex implements VectorIndexLike {
  private deps?: LanceDeps;
  private depsFailed = false;
  private lastSync?: VectorSyncResult;
  private indexChunks?: number;
  private cachedTable?: { dir: string; table: LanceTable };

  constructor(private homeDir = os.homedir(), private transport: typeof fetch = globalThis.fetch) {}

  public lastSyncResult(): VectorSyncResult | undefined { return this.lastSync; }
  public chunkCount(): number | undefined { return this.indexChunks; }

  private async loadDeps(): Promise<LanceDeps | undefined> {
    if (this.depsFailed) return undefined;
    if (!this.deps) {
      try {
        // Pi may load this bundle through ~/.pi/agent/extensions/*.js symlinks.
        // Anchor resolution to the real file, not the extension directory: Bun's
        // bare dynamic imports there can trigger auto-install despite local deps.
        // resolve() also fails locally for missing packages, without auto-install.
        const requireFromExtension = createRequire(fs.realpathSync(fileURLToPath(import.meta.url)));
        const lanceUrl = pathToFileURL(requireFromExtension.resolve('@lancedb/lancedb')).href;
        const arrowUrl = pathToFileURL(requireFromExtension.resolve('apache-arrow')).href;
        const [lancedb, arrow] = await Promise.all([
          import(lanceUrl), import(arrowUrl),
        ]);
        this.deps = { lancedb, arrow };
      } catch {
        this.depsFailed = true;
        return undefined;
      }
    }
    return this.deps;
  }

  private static available(config: JevNavigatorConfig, key: string | undefined): boolean {
    return config.enableVectorRecall !== false && !!config.embeddingEndpoint?.trim() && !!key;
  }

  private dbDir(projectRoot: string): { dir: string; project: string | null; memoryDir: string } {
    const scope = resolveHermesScope(projectRoot, this.homeDir);
    return {
      dir: path.join(scope.agentRoot, 'jev-index', 'lancedb'),
      project: scope.project,
      memoryDir: scope.memoryDir,
    };
  }

  public async search(
    queryText: string,
    projectRoot: string,
    config: JevNavigatorConfig,
    options: { signal?: AbortSignal; secrets?: string[] } = {},
  ): Promise<VectorSearchResult> {
    const start = performance.now();
    const done = (status: VectorStatus, ids: string[] = []): VectorSearchResult =>
      ({ status, ids, latencyMs: Math.round(performance.now() - start) });
    const apiKey = resolveEmbeddingKey(config, this.homeDir);
    if (!HermesVectorIndex.available(config, apiKey)) return done('disabled');
    const deps = await this.loadDeps();
    if (!deps) return done('unavailable');
    const { dir, project } = this.dbDir(projectRoot);
    if (!fs.existsSync(dir)) return done('unavailable');
    // Query embedding runs concurrently with opening (or reusing) the table.
    const embeddedPromise = embedTexts([QUERY_PREFIX + queryText], this.transport, config, apiKey!,
      options.secrets ?? [], Math.min(config.embeddingTimeoutMs ?? DEFAULT_EMBEDDING_TIMEOUT_MS, 3000),
      options.signal);
    const tablePromise = this.openTableHandle(deps, dir).catch((): undefined => undefined);
    const [table, embedded] = await Promise.all([tablePromise, embeddedPromise]);
    if (!table) return done('unavailable');
    if (embedded.status !== 'ready') return done(embedded.status);
    if (options.signal?.aborted) return done('error');
    const limit = Math.min(config.vectorCandidateLimit ?? DEFAULT_VECTOR_LIMIT, 128);
    try {
      const where = project ? `project IS NULL OR project = ${sqlQuote(project)}` : 'project IS NULL';
      const rows = await table.query()
        .nearestTo(Array.from(embedded.vectors[0]))
        .where(where)
        .limit(limit * 2)
        .select(['id', 'hermes_id', '_distance'])
        .toArray() as Array<{ hermes_id: number }>;
      const seen = new Set<number>();
      const ids: string[] = [];
      for (const row of rows) {
        if (seen.has(row.hermes_id)) continue;
        seen.add(row.hermes_id);
        ids.push(`hermes_${row.hermes_id}`);
        if (ids.length >= limit) break;
      }
      table.countRows().then(count => { this.indexChunks = count; }).catch(() => undefined);
      return done('ready', ids);
    } catch {
      // A cached handle that fails mid-query is dropped; the next call re-opens.
      this.cachedTable = undefined;
      return done('error');
    }
  }

  private async openTableHandle(deps: LanceDeps, dir: string): Promise<LanceTable | undefined> {
    if (this.cachedTable?.dir === dir) return this.cachedTable.table;
    // Other Pi processes sync (and compact) this index; check for the latest
    // version on every read so a cached handle never serves removed files.
    const db = await deps.lancedb.connect(dir, { readConsistencyInterval: 0 });
    if (!(await db.tableNames()).includes(VECTOR_TABLE)) return undefined;
    const table = await db.openTable(VECTOR_TABLE);
    this.cachedTable = { dir, table };
    return table;
  }

  public async sync(
    projectRoot: string,
    config: JevNavigatorConfig,
    options: { signal?: AbortSignal; secrets?: string[] } = {},
  ): Promise<VectorSyncResult> {
    const start = performance.now();
    const record = (status: VectorStatus, added = 0, deleted = 0): VectorSyncResult => {
      const result: VectorSyncResult = {
        status, added, deleted, chunks: this.indexChunks ?? 0,
        latencyMs: Math.round(performance.now() - start), finishedAt: new Date().toISOString(),
      };
      this.lastSync = result;
      return result;
    };
    const apiKey = resolveEmbeddingKey(config, this.homeDir);
    if (!HermesVectorIndex.available(config, apiKey)) return record('disabled');
    const deps = await this.loadDeps();
    if (!deps) return record('unavailable');
    const { dir, memoryDir } = this.dbDir(projectRoot);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const lockPath = path.join(dir, '.sync.lock');
    let lockFd: number;
    try {
      lockFd = fs.openSync(lockPath, 'wx', 0o600);
    } catch {
      try {
        const stat = fs.statSync(lockPath);
        if (Date.now() - stat.mtimeMs < LOCK_MAX_AGE_MS) return record('busy');
        fs.unlinkSync(lockPath);
        lockFd = fs.openSync(lockPath, 'wx', 0o600);
      } catch { return record('busy'); }
    }
    try {
      // A missing or unreadable Hermes store must never wipe the derived index:
      // an empty source would otherwise mark every stored row stale and force a
      // full re-embed. Fail open with the index untouched.
      const dbFile = path.join(memoryDir, 'sessions.db');
      if (!fs.existsSync(dbFile)) return record('unavailable');
      let source: Array<{ id: number; project: string | null; content: string }>;
      {
        let db: DatabaseSync | undefined;
        try {
          db = new DatabaseSync(dbFile, { readOnly: true });
          db.exec('PRAGMA query_only = ON');
          source = db.prepare('SELECT id, project, content FROM memories')
            .all() as unknown as typeof source;
        } catch { return record('unavailable'); }
        finally { try { db?.close(); } catch { /* best effort */ } }
      }
      const model = config.embeddingModel ?? DEFAULT_EMBEDDING_MODEL;
      const dims = config.embeddingDims ?? DEFAULT_EMBEDDING_DIMS;
      const db = await deps.lancedb.connect(dir);
      const schema = new deps.arrow.Schema([
        new deps.arrow.Field('id', new deps.arrow.Utf8(), false),
        new deps.arrow.Field('hermes_id', new deps.arrow.Int32(), false),
        new deps.arrow.Field('chunk_index', new deps.arrow.Int32(), false),
        new deps.arrow.Field('project', new deps.arrow.Utf8(), true),
        new deps.arrow.Field('source_hash', new deps.arrow.Utf8(), false),
        new deps.arrow.Field('model', new deps.arrow.Utf8(), false),
        new deps.arrow.Field('embedded_at', new deps.arrow.Utf8(), false),
        new deps.arrow.Field('vector', new deps.arrow.FixedSizeList(dims,
          new deps.arrow.Field('item', new deps.arrow.Float(deps.arrow.Precision.SINGLE), false)), false),
      ]);
      const table = (await db.tableNames()).includes(VECTOR_TABLE)
        ? await db.openTable(VECTOR_TABLE)
        : await db.createEmptyTable(VECTOR_TABLE, schema);

      const existing = new Map<string, { hash: string; model: string; hermesId: number }>();
      const stored: Array<{ id: string; hermes_id: number; source_hash: string; model: string }> =
        await table.query().select(['id', 'hermes_id', 'source_hash', 'model']).toArray();
      for (const row of stored) {
        existing.set(row.id, { hash: row.source_hash, model: row.model, hermesId: row.hermes_id });
      }

      interface Spec { id: string; hermesId: number; chunkIndex: number; project: string | null; hash: string; text: string }
      const desired = new Map<string, Spec>();
      for (const row of source) {
        const hash = createHash('sha256').update(row.content, 'utf8').digest('hex');
        for (const [index, text] of chunkMemoryContent(row.content).entries()) {
          const id = `hermes_${row.id}#${index}`;
          desired.set(id, { id, hermesId: row.id, chunkIndex: index, project: row.project ?? null, hash, text });
        }
      }

      // An empty read over a populated index is suspicious, not a mass delete:
      // treat it like a failed read and leave the index alone.
      if (!source.length && existing.size) return record('unavailable');
      const stale = new Set<string>();
      for (const [id, row] of existing) {
        const spec = desired.get(id);
        if (!spec || spec.hash !== row.hash || row.model !== model) stale.add(id);
      }
      const missing = [...desired.values()].filter(spec => !existing.has(spec.id) || stale.has(spec.id))
        .slice(0, SYNC_CHUNK_CAP);

      let deleted = 0;
      if (stale.size) {
        const ids = [...stale];
        for (let i = 0; i < ids.length; i += 500) {
          await table.delete(`id IN (${ids.slice(i, i + 500).map(sqlQuote).join(',')})`);
        }
        deleted = ids.length;
      }

      const secrets = options.secrets ?? [];
      const embedded: Array<Record<string, unknown>> = [];
      let failed: VectorStatus | undefined;
      let cursor = 0;
      const embeddedAt = new Date().toISOString();
      const worker = async () => {
        while (cursor < missing.length && !failed && !options.signal?.aborted) {
          const batch = missing.slice(cursor, cursor += EMBED_BATCH);
          const result = await embedTexts(batch.map(spec => DOC_PREFIX + spec.text),
            this.transport, config, apiKey!, secrets, SYNC_BATCH_TIMEOUT_MS, options.signal);
          if (result.status !== 'ready') { failed = result.status; return; }
          for (const [index, spec] of batch.entries()) {
            embedded.push({
              id: spec.id, hermes_id: spec.hermesId, chunk_index: spec.chunkIndex,
              project: spec.project, source_hash: spec.hash, model,
              embedded_at: embeddedAt, vector: Array.from(result.vectors[index]),
            });
          }
        }
      };
      await Promise.all(Array.from({ length: EMBED_CONCURRENCY }, () => worker()));

      let added = 0;
      if (embedded.length) {
        for (let i = 0; i < embedded.length; i += WRITE_BATCH) {
          await table.add(deps.lancedb.makeArrowTable(embedded.slice(i, i + WRITE_BATCH) as never[], { schema }));
        }
        added = embedded.length;
      }
      if (added || deleted) {
        try { await table.optimize({ cleanupOlderThan: new Date() }); } catch { /* cosmetic */ }
      }
      try { this.indexChunks = await table.countRows(); } catch { /* keep last known count */ }
      return record(failed ?? (options.signal?.aborted ? 'error' : 'ready'), added, deleted);
    } catch {
      return record('error');
    } finally {
      // A sync may have added/deleted rows; do not let search reuse a handle
      // bound to an older version.
      if (this.cachedTable?.dir === dir) this.cachedTable = undefined;
      try { fs.closeSync(lockFd!); } catch { /* already closed */ }
      try { fs.unlinkSync(lockPath); } catch { /* released by another path */ }
    }
  }
}
