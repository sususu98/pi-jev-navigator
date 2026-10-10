// Vector retrieval over the LanceDB memories table with the same Hermes scope filter as the SQLite path.
import fs from 'node:fs';
import { openDb, embedWithRetry, getApiKey, QUERY_PREFIX } from '../lib.mjs';
const queries = JSON.parse(fs.readFileSync('queries.json', 'utf8'));
const lex = new Map(JSON.parse(fs.readFileSync('lexical.json', 'utf8')).map(r => [r.qid, r]));
const table = await (await openDb()).openTable('memories');
const key = getApiKey(); const out = [];
const sq = s => `'${s.replace(/'/g, "''")}'`;
for (const q of queries) {
  const scope = lex.get(q.qid).scopeProject;
  let t = performance.now();
  const [vec] = await embedWithRetry([QUERY_PREFIX + q.prompt], key);
  const embedMs = performance.now() - t; t = performance.now();
  const rows = await table.search(vec).where(scope ? `project IS NULL OR project = ${sq(scope)}` : 'project IS NULL')
    .select(['hermes_id', 'project']).limit(80).toArray();
  const searchMs = performance.now() - t;
  const ids = [], dist = []; const seen = new Set();
  for (const r of rows) { const id = `hermes_${r.hermes_id}`; if (seen.has(id)) continue; seen.add(id); ids.push(id); dist.push(r._distance); }
  if (rows.some(r => r.project !== null && r.project !== scope)) throw new Error('scope filter leak ' + q.qid);
  out.push({ qid: q.qid, ids: ids.slice(0, 40), dist: dist.slice(0, 40), embedMs, searchMs });
}
fs.writeFileSync('vector.json', JSON.stringify(out, null, 1));
console.log('done', out.length); process.exit(0);
