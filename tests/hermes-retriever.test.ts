import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { HermesMemoryRetriever, buildMemoryQueries, buildTypoFallbackQueries } from '../src/memory/hermes-retriever.ts';
import { JevPrompter } from '../src/jev/prompter.ts';
import { JevNavigator } from '../src/index.ts';
import { formatMemoryRetrieval, formatTokens } from '../src/jev/stats.ts';
import { makeHermesDatabase } from './memory-support.ts';
import { put, responseFor } from './support.ts';

let base: string, home: string, root: string;
beforeEach(() => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), 'jev-hermes-retrieve-'));
  home = path.join(base, 'home'); root = path.join(base, 'CPA');
  fs.mkdirSync(home); fs.mkdirSync(root);
});
afterEach(() => fs.rmSync(base, { recursive: true, force: true }));

describe('read-only Hermes retrieval', () => {
  it('queries global, current project, and cross-project memories simultaneously', () => {
    const file = makeHermesDatabase(home, [
      { content: 'WebSocket global constraint' },
      { content: 'WebSocket project constraint', project: 'CPA' },
      { content: 'WebSocket cross-project constraint', project: 'foreign' },
    ]);
    const before = fs.readFileSync(file);
    const result = new HermesMemoryRetriever(home).retrieve('WebSocket', root);
    expect(result.stats.eligible).toBe(3);
    expect(result.memories).toHaveLength(3);
    expect(result.memories.map(m => m.project)).toEqual(['CPA', 'global', 'foreign']);
    expect(fs.readFileSync(file)).toEqual(before);
  });

  it('inherits the main repository identity for linked worktrees and prioritizes canonical project first', () => {
    execFileSync('git', ['init', '-q', root]);
    execFileSync('git', ['-C', root, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '--allow-empty', '-qm', 'initial']);
    const worktree = path.join(base, 'different-worktree-name');
    execFileSync('git', ['-C', root, 'worktree', 'add', '-qb', 'test', worktree]);
    makeHermesDatabase(home, [{ content: 'WebSocket CPA rule', project: 'CPA' }, { content: 'WebSocket other rule', project: 'different-worktree-name' }]);
    const r = new HermesMemoryRetriever(home).retrieve('WebSocket', worktree);
    expect(r.stats.eligible).toBe(2);
    expect(r.stats.project).toBe('CPA');
    expect(r.memories[0].project).toBe('CPA');
  });

  it('respects configured Hermes memoryDir and its legacy alias', () => {
    const custom = path.join(home, 'custom-store');
    makeHermesDatabase(home, [{ content: 'WebSocket custom rule' }], custom);
    put(path.join(home, '.pi/agent/hermes-memory-config.json'), JSON.stringify({ memoryDir: custom }));
    expect(new HermesMemoryRetriever(home).retrieve('WebSocket', root).memories[0].rule).toContain('custom');
    makeHermesDatabase(home, [{ content: 'WebSocket modern rule' }]);
    put(path.join(home, '.pi/agent/hermes-memory-config.json'), JSON.stringify({ memoryDir: path.join(home, '.pi/agent/memory') }));
    expect(new HermesMemoryRetriever(home).retrieve('WebSocket', root).memories[0].rule).toContain('modern');
  });

  it('finds matching old constraints regardless of archive recency or corpus size', () => {
    makeHermesDatabase(home, [
      ...Array.from({ length: 1800 }, (_, i) => ({ content: `Unrelated maintenance ${i}` })),
      { content: 'WebSocket critical old correction', created: '2020-01-01' },
    ]);
    const r = new HermesMemoryRetriever(home).retrieve('WebSocket', root);
    expect(r.stats.eligible).toBe(1801);
    expect(r.stats.candidates).toBe(1);
    expect(r.memories[0].rule).toContain('critical old');
  });

  it('bounds actual serialized memory question and candidate counts without clipping rules', () => {
    makeHermesDatabase(home, Array.from({ length: 100 }, (_, i) => ({ content: `WebSocket constraint ${i}: ${'Whole rule '.repeat(100)}`, project: i % 2 ? 'CPA' : null })));
    const r = new HermesMemoryRetriever(home).retrieve('WebSocket', root, { maxCandidates: 8, maxTokens: 1500 });
    const questions = Object.fromEntries(Object.entries(new JevPrompter().buildQuestions('', [], [], r.memories).questions).filter(([id]) => id.startsWith('q5_memory_')));
    expect(r.memories.length).toBeGreaterThan(0);
    expect(r.memories.length).toBeLessThanOrEqual(8);
    expect(Math.ceil(Buffer.byteLength(JSON.stringify(questions)) / 2.85)).toBeLessThanOrEqual(1500);
    expect(r.stats.budgetLimited).toBe(true);
    expect(new Set(r.memories.map(m => m.project)).size).toBe(2);
    expect(r.memories.every(m => m.rule.endsWith('Whole rule '))).toBe(true);
  });

  it('recalls mixed Chinese/identifier tasks without topic aliases and splits Unicode colons', () => {
    makeHermesDatabase(home, [
      { content: 'Orchid Atlas Messages baseUrl 配置必须使用根地址，不要重复拼接路径', target: 'memory', category: 'convention' },
      { content: 'Orchid 公共调度器冷却上限风险，禁止统一截断周限额等待', category: 'insight', target: 'failure', project: 'CPA' },
      ...Array.from({ length: 40 }, (_, i) => ({ content: `Orchid unrelated convention ${i}`, category: 'insight', target: 'memory' })),
    ]);
    const retriever = new HermesMemoryRetriever(home);
    const first = retriever.retrieve('只读分析 Orchid Atlas Messages：baseUrl 配置有何约束？', root);
    expect(first.memories.some(m => m.id === 'hermes_1')).toBe(true);
    expect(buildMemoryQueries('Orchid Atlas Messages：baseUrl')).not.toContain('"Orchid" AND "Atlas" AND "Messages:baseUrl"');
    const second = retriever.retrieve('Orchid 公共调度器统一加冷却上限，有何风险？', root);
    expect(second.memories.some(m => m.id === 'hermes_2')).toBe(true);
  });

  it('protects correction/preference candidate representation from ordinary memories', () => {
    makeHermesDatabase(home, [
      ...Array.from({ length: 60 }, (_, i) => ({ content: `WebSocket ordinary ${i}`, target: 'memory', category: 'insight' })),
      { content: 'WebSocket safety correction long rule', category: 'correction' },
    ]);
    const r = new HermesMemoryRetriever(home).retrieve('WebSocket', root, { maxCandidates: 2 });
    expect(r.memories.some(m => m.category === 'correction')).toBe(true);
  });

  it('refreshes live SQLite records immediately without a five-minute cache', () => {
    const file = makeHermesDatabase(home, [{ content: 'WebSocket initial' }]);
    const retriever = new HermesMemoryRetriever(home);
    expect(retriever.retrieve('WebSocket', root).memories).toHaveLength(1);
    const db = new DatabaseSync(file);
    db.exec("INSERT INTO memories VALUES(2,NULL,'failure','correction','WebSocket added','2026-09-30','2026-09-30'); INSERT INTO memory_fts(rowid,content) VALUES(2,'WebSocket added')"); db.close();
    expect(retriever.retrieve('WebSocket', root).memories).toHaveLength(2);
  });

  it('never falls back to all Markdown on empty/missing/corrupt/unsupported SQLite', () => {
    put(path.join(home, '.pi/agent/pi-hermes-memory/failures.md'), '[correction] SECRET_FALLBACK');
    const retriever = new HermesMemoryRetriever(home);
    expect(retriever.retrieve('WebSocket', root).stats.status).toBe('unavailable');
    const file = makeHermesDatabase(home, [{ content: 'Unrelated memory' }]);
    expect(retriever.retrieve('WebSocket', root).stats.status).toBe('empty');
    const db = new DatabaseSync(file); db.exec('DROP TABLE memory_fts'); db.close();
    expect(retriever.retrieve('WebSocket', root).stats.status).toBe('unsupported');
    fs.writeFileSync(file, 'invalid SQLite');
    expect(retriever.retrieve('WebSocket', root).memories).toEqual([]);
    expect(fs.readFileSync(file, 'utf8')).toBe('invalid SQLite');
  });

  it('recalls late identifiers, compound filenames and acronym boundaries without aliases', () => {
    makeHermesDatabase(home, [
      { content: 'signature safety isolation', project: 'CPA' },
      { content: 'Response payload contract', project: 'CPA' },
      { content: 'thought signature must remain bound', project: 'CPA' },
    ]);
    const retriever = new HermesMemoryRetriever(home);
    const tasks = [
      '请在 worktree 阅读 AGENTS.md 然后使用 CPA 修复 signature',
      '/Users/example/workspace/project/.worktrees/branch docs/long-design-file.md internal/cache/thought_signature.go',
      'Please inspect HTTPResponseSignature',
      'Please inspect thought-signature',
      `${Array.from({ length: 80 }, (_, i) => `prefix${i}`).join(' ')} thought_signature`,
      `只读审查 ${'工程验证运行测试 '.repeat(1500)} thought_signature`,
    ];
    for (const task of tasks) {
      const result = retriever.retrieve(task, root);
      expect(result.memories.some(memory => memory.rule.includes('signature'))).toBe(true);
      expect(buildMemoryQueries(task).length).toBeLessThanOrEqual(32);
    }
    expect(retriever.retrieve('HTTPResponseSignature', root).memories.some(memory => memory.rule.includes('Response'))).toBe(true);
  });

  it('retains late Chinese lexical evidence in bounded distributed windows', () => {
    makeHermesDatabase(home, [{ content: '磁盘队列刷新必须原样回放', project: 'CPA' }]);
    const task = `只读 ${'工程验证运行测试 '.repeat(1500)} 修复磁盘队列刷新`;
    expect(new HermesMemoryRetriever(home).retrieve(task, root).memories).toHaveLength(1);
  });

  it('plans view coverage before long boilerplate spends the serialized budget', () => {
    makeHermesDatabase(home, [
      { content: `worktree guard ${'whole generic rule '.repeat(300)}`, category: 'correction' },
      { content: `worktree general ${'whole generic rule '.repeat(300)}` },
      { content: 'Quasar capsule binding must not cross tenants', project: 'CPA' },
      { content: 'Quasar capsule FIFO refresh does not expire', project: 'CPA', category: 'correction' },
    ]);
    const result = new HermesMemoryRetriever(home).retrieve('worktree AGENTS.md internal/cache/Quasar_capsule.go', root, { maxTokens: 1800 });
    expect(result.memories.some(memory => memory.rule.includes('binding'))).toBe(true);
    expect(result.memories.some(memory => memory.rule.includes('FIFO'))).toBe(true);
    expect(result.stats.estimatedTokens).toBeLessThanOrEqual(1800);
    expect(result.stats.budgetLimited).toBe(true);
  });

  it('keeps baseline and prior-context sources bounded and records candidate index identities', () => {
    makeHermesDatabase(home, [
      { content: 'Orchid capsule storage', project: 'CPA' },
      { content: 'worktree boundary', category: 'correction' },
      { content: 'Orchid capsule cross-project storage', project: 'other' },
    ]);
    const result = new HermesMemoryRetriever(home).retrieve('worktree', root, { contextText: 'Orchid_capsule' });
    expect(result.memories.some(memory => memory.rule.includes('storage'))).toBe(true);
    expect(result.memories.some(memory => memory.rule.includes('boundary'))).toBe(true);
    expect(result.memories.some(memory => memory.project === 'other')).toBe(true);
    expect(result.stats.candidateIds).toEqual(result.memories.map(memory => memory.id));
    expect(result.stats.estimatedTokens).toBeLessThanOrEqual(8000);
  });

  it('leaves recalled memory uninjected when Jev rejects all applicability signals', async () => {
    makeHermesDatabase(home, [{ content: 'Quasar capsule complete constraint', project: 'CPA' }]);
    const nav = new JevNavigator(root, { apiKey: 'FAKE', enableSkills: false, enableSubsystems: false,
      logDecisions: false }, home, (async (_url, init) => {
      const request = JSON.parse(String(init?.body));
      const response = responseFor(request);
      for (const id of Object.keys(request.questions).filter(id => id.startsWith('q5_memory_'))) {
        response.answers[id] = { type: 'noul', noul: 0.1 };
      }
      return Response.json(response);
    }) as typeof fetch);
    const result = await nav.processUserPrompt('Quasar_capsule.go');
    expect(result.decision?.memoryRetrieval?.candidates).toBe(1);
    expect(result.decision?.activatedMemoryGuards).toEqual([]);
    expect(result.enrichedPrompt).not.toContain('complete constraint');
  });

  it('does not let a long prior-context query list displace the baseline task', () => {
    makeHermesDatabase(home, [{ content: 'Quasar must preserve capsule binding', project: 'CPA' }]);
    const extras = Array.from({ length: 6 }, (_, i) => `alpha${i}_beta${i}_gamma${i}_delta${i}`);
    const result = new HermesMemoryRetriever(home).retrieve('Quasar', root, { contextText: extras.join(' ') });
    expect(result.memories).toHaveLength(1);
    expect(result.stats.queries).toBeLessThanOrEqual(384);
  });

  it('keeps directory identifiers and non-Latin Unicode words searchable', () => {
    makeHermesDatabase(home, [
      { content: 'WebSocket reconnect scope must be isolated', project: 'CPA' },
      { content: 'авторизация сохраняет область клиента', project: 'CPA' },
    ]);
    const retriever = new HermesMemoryRetriever(home);
    expect(retriever.retrieve('internal/WebSocket/config.go', root).memories.some(memory => memory.rule.includes('WebSocket'))).toBe(true);
    expect(retriever.retrieve('авторизация', root).memories.some(memory => memory.rule.includes('авторизация'))).toBe(true);
  });

  it('recalls a later correction beyond a crowded lexical top-20 view', () => {
    makeHermesDatabase(home, [
      ...Array.from({ length: 30 }, (_, i) => ({ content: `Orchid capsule old constraint ${i}`,
        project: 'CPA', category: 'correction', created: '2020-01-01' })),
      { content: `Orchid capsule latest correction ${'complete later constraint '.repeat(30)}`,
        project: 'CPA', category: 'correction', created: '2026-10-02' },
    ]);
    const result = new HermesMemoryRetriever(home).retrieve('Orchid_capsule', root);
    expect(result.memories.some(memory => memory.rule.includes('latest correction'))).toBe(true);
    expect(result.stats.estimatedTokens).toBeLessThanOrEqual(8000);
  });

  it('fuses global and cross-project vector recall with the lexical baseline via RRF', () => {
    makeHermesDatabase(home, [
      { content: 'WebSocket lexical and vector overlap', project: 'CPA' },
      { content: 'unrelated note without matching tokens', project: 'CPA' },
      { content: 'cross-project vector hit without lexical match', project: 'other' },
      { content: 'WebSocket second lexical hit', project: 'CPA' },
    ]);
    const retriever = new HermesMemoryRetriever(home);
    const vector = { status: 'ready' as const, latencyMs: 5,
      ids: ['hermes_2', 'hermes_3', 'hermes_999', 'hermes_1'] };
    const fused = retriever.retrieve('WebSocket', root, { vector });
    // A lexically unmatched vector id and cross-project vector id both become candidates; deleted ids are ignored.
    expect(fused.memories.some(memory => memory.id === 'hermes_2')).toBe(true);
    expect(fused.memories.some(memory => memory.id === 'hermes_3')).toBe(true);
    expect(fused.memories.some(memory => memory.id === 'hermes_999')).toBe(false);
    // Ranked high in both lists wins the fused order.
    expect(fused.memories[0].id).toBe('hermes_1');
    expect(fused.stats.vector).toEqual({ status: 'ready', latencyMs: 5, hits: 3, fused: 3 });
    // Omitting vector ids produces identical candidates to no vector option at all.
    const baseline = retriever.retrieve('WebSocket', root);
    const empty = retriever.retrieve('WebSocket', root, { vector: { status: 'ready', latencyMs: 1, ids: [] } });
    expect(empty.memories).toEqual(baseline.memories);
    const { vector: _vectorChannel, ...emptyStats } = empty.stats;
    expect({ ...baseline.stats, latencyMs: 0 }).toEqual({ ...emptyStats, latencyMs: 0 });
    const failed = retriever.retrieve('WebSocket', root, { vector: { status: 'timeout', latencyMs: 300, ids: [] } });
    expect(failed.memories).toEqual(baseline.memories);
    expect(failed.stats.vector).toEqual({ status: 'timeout', latencyMs: 300, hits: 0, fused: 0 });
  });

  it('uses prior user requests only for the mechanical baseline', () => {
    makeHermesDatabase(home, [
      { content: 'Orchid capsule tenant isolation', target: 'memory', project: 'CPA' },
      { content: 'unrelated database note', target: 'memory', project: 'CPA' },
    ]);
    const retriever = new HermesMemoryRetriever(home);
    expect(retriever.retrieve('continue', root).memories).toEqual([]);
    const fallback = retriever.retrieve('continue', root, { contextText: 'Implement Orchid capsule' });
    expect(fallback.memories.map(memory => memory.rule)).toEqual(['Orchid capsule tenant isolation']);
  });

  it('quotes lexical queries, bounds input and honors cancellation/zero budgets', () => {
    expect(buildMemoryQueries('CPA " OR NOT ; DROP TABLE memories --')).not.toEqual([]);
    expect(buildMemoryQueries('汉字')).toEqual([]); // trigram cannot index two-character terms
    expect(buildMemoryQueries('term '.repeat(100000)).length).toBeLessThanOrEqual(7);
    const retriever = new HermesMemoryRetriever(home);
    expect(retriever.retrieve('WebSocket', root, { maxCandidates: 0 }).stats.status).toBe('disabled');
    expect(retriever.retrieve('WebSocket', root, { signal: AbortSignal.abort() }).stats.status).toBe('cancelled');
  });

  it('does not send the corpus to Jev and reports retrieval/selection separately', async () => {
    makeHermesDatabase(home, [...Array.from({ length: 1800 }, (_, i) => ({ content: `Irrelevant note ${i}` })), { content: 'WebSocket must preserve deadlines' }]);
    let requests = 0;
    const transport = (async (_url, init) => {
      requests++;
      const req = JSON.parse(String(init?.body));
      expect(JSON.stringify(req)).not.toContain('Irrelevant note');
      const ids = Object.keys(req.questions).filter(id => id.startsWith('q5_memory_'));
      expect(ids).toHaveLength(1);
      const response = responseFor(req);
      response.answers[ids[0]] = { type: 'noul', noul: 0.95 };
      return Response.json(response);
    }) as typeof fetch;
    const nav = new JevNavigator(root, { apiKey: 'FAKE', enableSkills: false, enableSubsystems: false, logDecisions: false }, home, transport);
    const r = await nav.processUserPrompt('WebSocket');
    expect(requests).toBe(1);
    expect(r.decision?.memoryRetrieval?.eligible).toBe(1801);
    expect(r.decision?.memoryRetrieval?.candidates).toBe(1);
    expect(r.decision?.memoryRetrieval?.selected).toBe(1);
    expect(formatMemoryRetrieval(r.decision!.memoryRetrieval!)).toContain('1,801 eligible → 1 candidates → 1 selected');
    expect(formatMemoryRetrieval(r.decision!.memoryRetrieval!)).toContain('Retrieval:');
    expect(formatMemoryRetrieval(r.decision!.memoryRetrieval!)).toContain('estimated');
    expect(formatTokens(403051)).toBe('403.1K'); expect(formatTokens(1419609)).toBe('1.42M');
  });

  it('recalls single-edit Latin typos (e.g. commet, lancedp) and interleaves project/global vector candidates fairly', () => {
    makeHermesDatabase(home, [
      ...Array.from({ length: 10 }, (_, i) => ({ content: `Global build rule ${i}`, project: null })),
      { content: 'Project git commit messages must be in en-US English', project: 'CPA', category: 'correction' },
      { content: 'LanceDB vector index configuration for CPA', project: 'CPA' },
      { content: 'session.jsonl tail persistence invariant', project: 'CPA', category: 'convention' },
    ]);
    const retriever = new HermesMemoryRetriever(home);
    expect(buildTypoFallbackQueries('commet 构建')).toContain('"comm" OR "mmet"');
    const typoCommit = retriever.retrieve('commet 构建', root);
    expect(typoCommit.memories.some(m => m.rule.includes('git commit messages'))).toBe(true);

    const typoLance = retriever.retrieve('lancedp 索引', root);
    expect(typoLance.memories.some(m => m.rule.includes('LanceDB vector index'))).toBe(true);

    const jsonlHit = retriever.retrieve('session.jsonl 尾巴', root);
    expect(jsonlHit.memories.some(m => m.rule.includes('session.jsonl tail'))).toBe(true);

    // Even when vector recall returns many global rows ahead of the project row, fairScopes interleaves the project row to the front.
    const vectorWithGlobalPrefix = {
      status: 'ready' as const,
      latencyMs: 10,
      ids: ['hermes_1', 'hermes_2', 'hermes_3', 'hermes_4', 'hermes_5', 'hermes_11'],
    };
    const fused = retriever.retrieve('unknown_query', root, { vector: vectorWithGlobalPrefix });
    expect(fused.memories.slice(0, 2).some(m => m.id === 'hermes_11')).toBe(true);
  });

  it('deduplicates identical content across projects, prioritizes current/global 2:2:1, and uses single-pass FTS5', () => {
    makeHermesDatabase(home, [
      { content: 'Duplicate CPA bridge architecture rule for antigravity', project: 'CPA', category: 'convention' },
      { content: 'Duplicate CPA bridge architecture rule for antigravity', project: 'cpa', category: 'convention' },
      { content: 'Current project antigravity retry guard one', project: 'CPA', category: 'correction' },
      { content: 'Current project antigravity retry guard two', project: 'CPA', category: 'correction' },
      { content: 'Global antigravity preference one', project: null, target: 'user' },
      { content: 'Global antigravity preference two', project: null, target: 'user' },
      { content: 'Other project antigravity note alpha', project: 'other-alpha' },
      { content: 'Other project antigravity note beta', project: 'other-beta' },
    ]);
    const retriever = new HermesMemoryRetriever(home);
    const res = retriever.retrieve('antigravity', root);
    // Single-pass FTS5 executes 1 query per lexical term (not 18+ per term).
    expect(res.stats.queries).toBeLessThanOrEqual(4);
    // Identical content duplicated under CPA and cpa appears only once, keeping canonical CPA.
    const dupMatches = res.memories.filter(m => m.rule.includes('Duplicate CPA bridge architecture'));
    expect(dupMatches).toHaveLength(1);
    expect(dupMatches[0].project).toBe('CPA');
    // Top 4 slots prioritize current and global ahead of cross-project hits (2:2:1).
    const top4Other = res.memories.slice(0, 4).filter(m => m.project !== 'CPA' && m.project !== 'global');
    expect(top4Other).toHaveLength(0);
    // Cross-project memories remain reachable in the candidate pool.
    expect(res.memories.some(m => m.project === 'other-alpha' || m.project === 'other-beta')).toBe(true);
  });

  it('produces bit-for-bit identical results between two-phase prepareLexical/finalizeRetrieval and retrieve()', () => {
    makeHermesDatabase(home, [
      { content: 'CPA antigravity retry guard alpha', project: 'CPA', category: 'correction' },
      { content: 'Global antigravity timeout preference beta', project: null, target: 'user' },
      { content: 'Unrelated lexical note recalled only by vector gamma', project: 'CPA', category: 'insight' },
      { content: 'Cross-project vector hit delta', project: 'other-proj', category: 'memory' },
    ]);
    const retriever = new HermesMemoryRetriever(home);
    const vector = { status: 'ready' as const, latencyMs: 12, ids: ['hermes_3', 'hermes_4', 'hermes_1'] };
    const loaded = new Set(['Global antigravity timeout preference beta']);

    const oneShot = retriever.retrieve('antigravity retry', root, {
      maxCandidates: 16, maxTokens: 4000, contextText: 'CPA', vector, loadedMemoryRules: loaded,
    });
    const prepared = retriever.prepareLexical('antigravity retry', root, {
      maxCandidates: 16, maxTokens: 4000, contextText: 'CPA', loadedMemoryRules: loaded,
    });
    const twoPhase = retriever.finalizeRetrieval(prepared, vector);

    expect(twoPhase.memories).toEqual(oneShot.memories);
    expect({ ...twoPhase.stats, latencyMs: 0 }).toEqual({ ...oneShot.stats, latencyMs: 0 });
    expect(twoPhase.memories.map(m => m.id)).toContain('hermes_3');
    expect(twoPhase.stats.skippedLoaded).toBe(1);
  });
});
