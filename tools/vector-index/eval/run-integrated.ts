// Production code path after integration: HermesVectorIndex.search -> HermesMemoryRetriever.retrieve({ vector }).
import fs from 'node:fs'; import os from 'node:os';
import { HermesMemoryRetriever } from '../../../src/memory/hermes-retriever.ts';
import { HermesVectorIndex } from '../../../src/memory/vector-index.ts';
import { DEFAULT_CONFIG } from '../../../src/config/config-store.ts';
const queries = JSON.parse(fs.readFileSync('queries.json', 'utf8'));
const config = { ...DEFAULT_CONFIG, embeddingEndpoint: 'http://10.10.80.2:8888/v1/embeddings' };
const retriever = new HermesMemoryRetriever(os.homedir()); const index = new HermesVectorIndex(os.homedir());
const out: any[] = [];
for (const q of queries) {
  const t = performance.now();
  const vector = await index.search(q.prompt, q.project, config as any, {});
  const r = retriever.retrieve(q.prompt, q.project, { maxCandidates: 64, maxTokens: 8000, vector });
  out.push({ qid: q.qid, ids: r.memories.map(m => m.id), totalMs: performance.now() - t, vector: r.stats.vector });
}
fs.writeFileSync('integrated.json', JSON.stringify(out, null, 1));
const st = out.reduce((o, x) => (o[x.vector?.status] = (o[x.vector?.status] || 0) + 1, o), {} as any);
const ms = out.map(x => x.totalMs).sort((a, b) => a - b);
console.log('vector status', st, 'total ms p50', ms[30].toFixed(0), 'p90', ms[54].toFixed(0), 'avg candidates', (out.reduce((s, x) => s + x.ids.length, 0) / out.length).toFixed(1));
process.exit(0);
