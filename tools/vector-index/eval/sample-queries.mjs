// Sample real routed prompts from Jev telemetry (scope-faithful: keep each prompt's project root).
import fs from 'node:fs'; import path from 'node:path'; import os from 'node:os';
const base = path.join(os.homedir(), '.pi/agent/jev-sessions'); const seen = new Set(); const pool = [];
for (const d of fs.readdirSync(base)) for (const f of fs.readdirSync(path.join(base, d)))
  for (const l of fs.readFileSync(path.join(base, d, f), 'utf8').split('\n')) {
    let r; try { r = JSON.parse(l); } catch { continue; }
    const p = typeof r.prompt === 'string' ? r.prompt.trim() : '';
    if (!r.project || p.length < 15 || p.length > 400 || p.startsWith('/') || seen.has(p)) continue;
    if (r.ts < Date.parse('2026-09-15')) continue;
    seen.add(p); pool.push({ prompt: p, project: r.project, ts: r.ts });
  }
let seed = 20261008; const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
const sample = pool.map(x => [rnd(), x]).sort((a, b) => a[0] - b[0]).slice(0, 60).map(([, x], i) => ({ qid: `q${String(i).padStart(2, '0')}`, ...x }));
fs.writeFileSync('queries.json', JSON.stringify(sample, null, 1));
const byProj = {}; for (const q of sample) byProj[path.basename(q.project)] = (byProj[path.basename(q.project)] || 0) + 1;
console.log('pool', pool.length, 'sampled', sample.length, byProj);
process.exit(0);
