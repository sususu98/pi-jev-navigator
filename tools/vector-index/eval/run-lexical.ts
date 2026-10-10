// Production SQLite/FTS5 retrieval exactly as src/index.ts calls it: mechanical baseline and Gemini keyword plan.
import fs from 'node:fs'; import os from 'node:os';
import { HermesMemoryRetriever } from '../../../src/memory/hermes-retriever.ts';
import { GeminiKeywordExtractor, DEFAULT_KEYWORD_MODEL } from '../../../src/memory/gemini-keyword-extractor.ts';
import { resolveHermesScope, hermesRecallRange } from '../../../src/memory/hermes-scope.ts';
const queries = JSON.parse(fs.readFileSync('queries.json', 'utf8'));
const retriever = new HermesMemoryRetriever(os.homedir());
const extractor = new GeminiKeywordExtractor(os.homedir(), globalThis.fetch);
const out: any[] = [];
for (const q of queries) {
  const scope = resolveHermesScope(q.project, os.homedir());
  const opts = { maxCandidates: 64, maxTokens: 8000 };
  let t = performance.now();
  const mech = retriever.retrieve(q.prompt, q.project, opts);
  const mechMs = performance.now() - t;
  const kw = await extractor.extract(q.prompt, { model: DEFAULT_KEYWORD_MODEL, timeoutMs: 7000, recentContext: [], memoryRange: hermesRecallRange(scope) });
  t = performance.now();
  const withKw = retriever.retrieve(q.prompt, q.project, { ...opts, extraTerms: kw.terms,
    queryGroups: kw.status === 'ready' ? kw.queryGroups : undefined, targets: kw.status === 'ready' ? kw.memoryTargets : undefined });
  const kwRetrMs = performance.now() - t;
  out.push({ qid: q.qid, scopeProject: scope.project,
    mech: { ids: mech.memories.map(m => m.id), ms: mechMs, eligible: mech.stats.eligible },
    kw: { ids: withKw.memories.map(m => m.id), retrievalMs: kwRetrMs, keywordMs: kw.latencyMs, status: kw.status, groups: kw.queryGroups } });
  console.log(q.qid, scope.project, 'mech', mech.memories.length, 'kw', kw.status, kw.latencyMs + 'ms', withKw.memories.length);
}
fs.writeFileSync('lexical.json', JSON.stringify(out, null, 1));
process.exit(0);
