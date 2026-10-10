import fs from 'node:fs';
const queries = JSON.parse(fs.readFileSync('queries.json', 'utf8'));
const lex = new Map(JSON.parse(fs.readFileSync('lexical.json', 'utf8')).map(r => [r.qid, r]));
import { DatabaseSync } from 'node:sqlite'; import os from 'node:os';
const live = new Set(new DatabaseSync(os.homedir() + '/.pi/agent/pi-hermes-memory/sessions.db', { readOnly: true }).prepare('SELECT id FROM memories').all().map(r => `hermes_${r.id}`));
let stale = 0;
const vec = new Map(JSON.parse(fs.readFileSync('vector.json', 'utf8')).map(r => { const ids = r.ids.filter(id => live.has(id) || (stale++, false)); return [r.qid, { ...r, ids }]; }));
console.log('stale vector ids (deleted from Hermes since indexing) dropped:', stale);
const integ = new Map(JSON.parse(fs.readFileSync('integrated.json', 'utf8')).map(r => [r.qid, r]));
const labels = JSON.parse(fs.readFileSync('labels.json', 'utf8'));
const rrf = (...lists) => { const s = new Map(); for (const l of lists) l.forEach((id, i) => s.set(id, (s.get(id) || 0) + 1 / (60 + i + 1))); return [...s].sort((a, b) => b[1] - a[1]).map(x => x[0]); };
const methods = {
  'A SQLite 机械检索': q => lex.get(q).mech.ids,
  'B SQLite+Gemini提词(现生产)': q => lex.get(q).kw.ids,
  'C 向量 LanceDB': q => vec.get(q).ids,
  'D 混合 RRF(B+C)': q => rrf(lex.get(q).kw.ids, vec.get(q).ids),
  'E 混合 RRF(A+C)': q => rrf(lex.get(q).mech.ids, vec.get(q).ids),
  'F 集成后生产代码': q => integ.get(q).ids,
};
const g = (q, id) => labels[q]?.[id];
const qs = queries.map(x => x.qid).filter(q => labels[q]);
const relSet = q => new Set(Object.entries(labels[q]).filter(([, v]) => v === 2).map(([k]) => k));
const withRel = qs.filter(q => relSet(q).size);
console.log(`queries judged=${qs.length}, with ≥1 directly-applicable(g=2) memory in pool=${withRel.length}`);
const dcg = (gs) => gs.reduce((s, x, i) => s + ((2 ** x) - 1) / Math.log2(i + 2), 0);
const rows = [];
for (const [name, f] of Object.entries(methods)) {
  let p5 = 0, p10 = 0, p2_10 = 0, rec10 = 0, ndcg = 0, mrr = 0, zero = 0, unj = 0, empty = 0, recBudget = 0;
  for (const q of qs) {
    const list = f(q); if (!list.length) empty++;
    const top = list.slice(0, 10); const gs = top.map(id => { const v = g(q, id); if (v === undefined) { unj++; return 0; } return v; });
    p5 += gs.slice(0, 5).filter(x => x >= 1).length / 5; p10 += gs.filter(x => x >= 1).length / 10; p2_10 += gs.filter(x => x === 2).length / 10;
    const ideal = Object.values(labels[q]).sort((a, b) => b - a).slice(0, 10); ndcg += dcg(ideal) ? dcg(gs) / dcg(ideal) : 0;
    const R = relSet(q);
    if (R.size) {
      rec10 += top.filter(id => R.has(id)).length / R.size;
      const first = gs.findIndex(x => x === 2); mrr += first >= 0 ? 1 / (first + 1) : 0; if (first < 0) zero++;
      const n = Math.max(lex.get(q).mech.ids.length, 1); recBudget += list.slice(0, n).filter(id => R.has(id)).length / R.size;
    }
  }
  const N = qs.length, M = withRel.length;
  rows.push({ 方法: name, 'P@5': (p5 / N).toFixed(3), 'P@10': (p10 / N).toFixed(3), '直接适用@10': (p2_10 / N).toFixed(3), 'Recall@10': (rec10 / M).toFixed(3),
    'Recall@同预算': (recBudget / M).toFixed(3), 'nDCG@10': (ndcg / N).toFixed(3), MRR: (mrr / M).toFixed(3), '前10无直接适用': `${zero}/${M}`, 空结果: empty, 未判: unj });
}
console.table(rows);
const avg = a => a.reduce((x, y) => x + y, 0) / a.length; const pct = (a, p) => [...a].sort((x, y) => x - y)[Math.floor(p * (a.length - 1))];
const L = qs.map(q => lex.get(q)), V = qs.map(q => vec.get(q));
console.log('latency ms  A mech p50/p90', pct(L.map(x => x.mech.ms), .5).toFixed(0), pct(L.map(x => x.mech.ms), .9).toFixed(0),
  '| B keyword p50/p90', pct(L.map(x => x.kw.keywordMs), .5), pct(L.map(x => x.kw.keywordMs), .9), '+ retrieval p50', pct(L.map(x => x.kw.retrievalMs), .5).toFixed(0),
  '| C embed p50/p90', pct(V.map(x => x.embedMs), .5).toFixed(0), pct(V.map(x => x.embedMs), .9).toFixed(0), '+ search p50', pct(V.map(x => x.searchMs), .5).toFixed(0));
console.log('B keyword status', L.reduce((o, x) => (o[x.kw.status] = (o[x.kw.status] || 0) + 1, o), {}), ' avg candidates A', avg(L.map(x => x.mech.ids.length)).toFixed(1), 'B', avg(L.map(x => x.kw.ids.length)).toFixed(1));
// Unique contributions: g=2 memories found in top10 by only one family
let onlyLex = 0, onlyVec = 0, both = 0;
for (const q of withRel) { const R = relSet(q); const a = new Set([...lex.get(q).mech.ids.slice(0, 10), ...lex.get(q).kw.ids.slice(0, 10)].filter(id => R.has(id))); const b = new Set(vec.get(q).ids.slice(0, 10).filter(id => R.has(id)));
  for (const id of R) { if (a.has(id) && b.has(id)) both++; else if (a.has(id)) onlyLex++; else if (b.has(id)) onlyVec++; } }
console.log(`directly-applicable memories in top10: both=${both} onlySQLite(A∪B)=${onlyLex} onlyVector=${onlyVec}`);
process.exit(0);
