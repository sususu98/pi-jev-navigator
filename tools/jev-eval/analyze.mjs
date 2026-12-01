#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

function parseArgs(argv) {
  let since = null;
  for (let i = 2; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--since' && i + 1 < argv.length) {
      since = argv[++i];
    } else if (arg.startsWith('--since=')) {
      since = arg.slice('--since='.length);
    }
  }
  return { since };
}

function findJsonlFiles(dir) {
  const files = [];
  if (!fs.existsSync(dir)) return files;
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...findJsonlFiles(full));
    } else if (entry.isFile() && entry.name.endsWith('.jsonl')) {
      files.push(full);
    }
  }
  return files;
}

function percentile(arr, p) {
  if (!arr.length) return 0;
  const sorted = [...arr].sort((a, b) => a - b);
  const idx = Math.min(Math.floor(sorted.length * p), sorted.length - 1);
  return sorted[idx];
}

const sessionCache = new Map();
function loadSessionMessages(sessionFile) {
  if (!sessionFile) return null;
  if (sessionCache.has(sessionFile)) return sessionCache.get(sessionFile);
  if (!fs.existsSync(sessionFile)) {
    sessionCache.set(sessionFile, null);
    return null;
  }
  try {
    const raw = fs.readFileSync(sessionFile, 'utf8');
    const lines = raw.split('\n');
    const messages = [];
    for (const line of lines) {
      if (!line.trim()) continue;
      try {
        const parsed = JSON.parse(line);
        if (parsed && parsed.type === 'message') {
          messages.push(parsed);
        }
      } catch {}
    }
    sessionCache.set(sessionFile, messages);
    return messages;
  } catch {
    sessionCache.set(sessionFile, null);
    return null;
  }
}

function extractMessageText(msg) {
  if (!msg) return '';
  const content = msg.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .filter((part) => part && part.type === 'text' && typeof part.text === 'string')
      .map((part) => part.text)
      .join('');
  }
  return '';
}

function extractSkillReads(messages) {
  const skills = [];
  for (const entry of messages) {
    const msg = entry?.message;
    if (msg?.role !== 'assistant' || !Array.isArray(msg.content)) continue;
    for (const part of msg.content) {
      if (part && typeof part === 'object' && part.type === 'toolCall') {
        const serialized = JSON.stringify(part.arguments ?? {});
        const match = serialized.match(/([\w.\-]+)\/SKILL\.md/);
        if (match) {
          skills.push(match[1]);
        }
      }
    }
  }
  return skills;
}

function skillDirName(skillObjOrStr) {
  if (!skillObjOrStr) return '';
  if (typeof skillObjOrStr === 'string') {
    const match = skillObjOrStr.match(/([\w.\-]+)\/SKILL\.md/);
    return match ? match[1] : path.basename(skillObjOrStr);
  }
  if (typeof skillObjOrStr === 'object') {
    if (typeof skillObjOrStr.path === 'string') {
      const match = skillObjOrStr.path.match(/([\w.\-]+)\/SKILL\.md/);
      if (match) return match[1];
    }
    return skillObjOrStr.name || '';
  }
  return '';
}

function main() {
  const { since } = parseArgs(process.argv);
  const baseDir = path.join(os.homedir(), '.pi', 'agent', 'jev-sessions');
  const files = findJsonlFiles(baseDir);

  const decisions = [];
  const outcomes = [];
  const outcomeByDecision = new Map(); // key -> outcome
  const outcomesBySession = new Map(); // session_id -> outcome[]

  for (const file of files) {
    try {
      const content = fs.readFileSync(file, 'utf8');
      const lines = content.split('\n');
      for (const line of lines) {
        if (!line.trim()) continue;
        let r;
        try { r = JSON.parse(line); } catch { continue; }
        const dateStr = r.iso ? r.iso.slice(0, 10) : new Date(r.ts).toISOString().slice(0, 10);
        if (since && dateStr < since) continue;

        if (r.type === 'outcome') {
          outcomes.push(r);
          const key = `${r.session_id || ''}:${r.decision_ts || 0}`;
          outcomeByDecision.set(key, r);
          const sid = r.session_id || '';
          if (sid) {
            let list = outcomesBySession.get(sid);
            if (!list) { list = []; outcomesBySession.set(sid, list); }
            list.push(r);
          }
        } else {
          decisions.push({ ...r, _dateStr: dateStr });
        }
      }
    } catch {}
  }

  console.log(`=== Jev Telemetry Analysis (since: ${since || 'all records'}) ===`);
  console.log(`Total records read: ${decisions.length} decisions, ${outcomes.length} outcomes\n`);

  // 1. Per-day statistics
  const byDay = new Map();
  for (const d of decisions) {
    const day = d._dateStr;
    if (!byDay.has(day)) {
      byDay.set(day, {
        day, total: 0, bypassed: 0, latencies: [],
        collect: [], vector: [], jev: [], totalTiming: [],
      });
    }
    const stat = byDay.get(day);
    stat.total++;
    if (d.bypassed) stat.bypassed++;
    if (typeof d.latency_ms === 'number' && Number.isFinite(d.latency_ms)) {
      stat.latencies.push(d.latency_ms);
    }
    if (d.timing && typeof d.timing === 'object') {
      if (typeof d.timing.collect_ms === 'number') stat.collect.push(d.timing.collect_ms);
      if (typeof d.timing.vector_ms === 'number') stat.vector.push(d.timing.vector_ms);
      if (typeof d.timing.jev_ms === 'number') stat.jev.push(d.timing.jev_ms);
      if (typeof d.timing.total_ms === 'number') stat.totalTiming.push(d.timing.total_ms);
    }
  }

  const sortedDays = [...byDay.keys()].sort();
  console.log('--- Per-day Overview ---');
  console.log('Date       | Total | Bypass% | Latency p50/p90 | Timing p50 (collect / vector / jev / total)');
  console.log('--------------------------------------------------------------------------------------------');
  for (const day of sortedDays) {
    const s = byDay.get(day);
    const bp = s.total > 0 ? ((s.bypassed / s.total) * 100).toFixed(1) : '0.0';
    const p50 = percentile(s.latencies, 0.50).toFixed(0);
    const p90 = percentile(s.latencies, 0.90).toFixed(0);
    let timingStr = 'N/A';
    if (s.totalTiming.length > 0) {
      const c = percentile(s.collect, 0.50).toFixed(0);
      const v = percentile(s.vector, 0.50).toFixed(0);
      const j = percentile(s.jev, 0.50).toFixed(0);
      const t = percentile(s.totalTiming, 0.50).toFixed(0);
      timingStr = `${c}ms / ${v}ms / ${j}ms / ${t}ms`;
    }
    console.log(`${day} | ${String(s.total).padStart(5)} | ${bp.padStart(6)}% | ${(p50 + 'ms / ' + p90 + 'ms').padEnd(15)} | ${timingStr}`);
  }
  console.log('');

  // 2. Skill Follow-Through
  let eligibleDecisions = 0;
  let matchedDecisions = 0;
  let totalRecs = 0;
  let followThisTurn = 0;
  let followEarlier = 0;
  let followNever = 0;
  let unrecommendedReadsCount = 0;
  const unrecommendedNames = new Map();

  for (const d of decisions) {
    if (d.bypassed) continue;
    if (!d.session_file) continue;
    eligibleDecisions++;

    const exactKey = `${d.session_id || ''}:${d.decision_ts ?? d.ts ?? 0}`;
    let outcome = outcomeByDecision.get(exactKey);
    if (!outcome && d.session_id && typeof d.ts === 'number') {
      const candidates = outcomesBySession.get(d.session_id) || [];
      outcome = candidates.find((o) => typeof o.decision_ts === 'number'
        && d.ts >= o.decision_ts && d.ts - o.decision_ts <= 15000
        && (o.prompt || '') === (d.prompt || ''));
    }

    const messages = loadSessionMessages(d.session_file);
    if (!messages || !messages.length) continue;

    const promptPrefix = (d.prompt || '').trim().slice(0, 200);
    let userIdx = -1;
    for (let i = messages.length - 1; i >= 0; i--) {
      if (
        messages[i].message?.role === 'user' &&
        extractMessageText(messages[i].message).trim().startsWith(promptPrefix)
      ) {
        userIdx = i;
        break;
      }
    }
    if (userIdx === -1) continue;
    matchedDecisions++;

    let nextUserIdx = messages.length;
    for (let i = userIdx + 1; i < messages.length; i++) {
      if (messages[i].message?.role === 'user') {
        nextUserIdx = i;
        break;
      }
    }

    const turnSkillReads = extractSkillReads(messages.slice(userIdx + 1, nextUserIdx));
    const earlierSkillReads = extractSkillReads(messages.slice(0, userIdx));
    const turnReadSet = new Set(turnSkillReads);
    const earlierReadSet = new Set(earlierSkillReads);

    if (outcome) {
      // Use outcome record directly
      const recs = outcome.recommended_skills || [];
      const followedSet = new Set(outcome.followed || []);
      for (const r of recs) {
        totalRecs++;
        if (followedSet.has(r)) {
          followThisTurn++;
        } else if (earlierReadSet.has(r)) {
          followEarlier++;
        } else {
          followNever++;
        }
      }
      if (Array.isArray(outcome.unrecommended_reads)) {
        unrecommendedReadsCount += outcome.unrecommended_reads.length;
        for (const u of outcome.unrecommended_reads) {
          unrecommendedNames.set(u, (unrecommendedNames.get(u) || 0) + 1);
        }
      }
    } else {
      // Fallback join
      const recs = [];
      if (Array.isArray(d.activated_skills)) {
        for (const s of d.activated_skills) {
          const name = skillDirName(s);
          if (name) recs.push(name);
        }
      } else if (d.activated_skill) {
        const name = skillDirName(d.activated_skill_path || d.activated_skill);
        if (name) recs.push(name);
      }

      for (const r of recs) {
        totalRecs++;
        if (turnReadSet.has(r)) {
          followThisTurn++;
        } else if (earlierReadSet.has(r)) {
          followEarlier++;
        } else {
          followNever++;
        }
      }

      const recSet = new Set(recs);
      for (const tr of turnSkillReads) {
        if (!recSet.has(tr)) {
          unrecommendedReadsCount++;
          unrecommendedNames.set(tr, (unrecommendedNames.get(tr) || 0) + 1);
        }
      }
    }
  }

  console.log('--- Skill Follow-Through ---');
  const matchPct = eligibleDecisions > 0 ? ((matchedDecisions / eligibleDecisions) * 100).toFixed(1) : '0.0';
  console.log(`Matched decisions to session turns: ${matchedDecisions} / ${eligibleDecisions} (${matchPct}%)`);
  if (totalRecs > 0) {
    const pTurn = ((followThisTurn / totalRecs) * 100).toFixed(1);
    const pEar = ((followEarlier / totalRecs) * 100).toFixed(1);
    const pNev = ((followNever / totalRecs) * 100).toFixed(1);
    console.log(`Total skill recommendations: ${totalRecs}`);
    console.log(`  - Followed this turn:   ${followThisTurn} (${pTurn}%)`);
    console.log(`  - Already read earlier: ${followEarlier} (${pEar}%)`);
    console.log(`  - Never read in session:${followNever} (${pNev}%)`);
  } else {
    console.log('No skill recommendations found in evaluated decisions.');
  }
  console.log(`Total unrecommended reads: ${unrecommendedReadsCount}`);
  if (unrecommendedNames.size > 0) {
    const topUnrec = [...unrecommendedNames.entries()].sort((a, b) => b[1] - a[1]).slice(0, 10);
    console.log('Top unrecommended skills read:', topUnrec.map(([k, v]) => `${k} (${v})`).join(', '));
  }
  console.log('');

  // 3. Threshold Sweep over skill_scores
  console.log('--- Threshold Sweep (over calibrated skill_scores) ---');
  const scoredDecisions = decisions.filter((d) => Array.isArray(d.skill_scores) && d.skill_scores.length > 0);
  if (scoredDecisions.length < 5) {
    console.log(`insufficient data: ${scoredDecisions.length} decisions with skill_scores`);
  } else {
    const thresholds = [0.5, 0.6, 0.7, 0.8, 0.9];
    console.log('Threshold | # Recommended | % Later Read (Precision) | % Actual Reads Covered (Recall)');
    console.log('-------------------------------------------------------------------------------------');

    for (const th of thresholds) {
      let recCount = 0;
      let recAndRead = 0;
      let totalActualReads = 0;
      let actualReadsCovered = 0;

      for (const d of scoredDecisions) {
        const messages = loadSessionMessages(d.session_file);
        if (!messages) continue;
        const promptPrefix = (d.prompt || '').trim().slice(0, 200);
        let userIdx = -1;
        for (let i = messages.length - 1; i >= 0; i--) {
          if (
            messages[i].message?.role === 'user' &&
            extractMessageText(messages[i].message).trim().startsWith(promptPrefix)
          ) {
            userIdx = i;
            break;
          }
        }
        if (userIdx === -1) continue;

        const laterReads = new Set(extractSkillReads(messages.slice(userIdx)));
        const candidateSkills = (d.skill_scores || []).filter((s) => s.p >= th).map((s) => s.name);
        recCount += candidateSkills.length;
        for (const name of candidateSkills) {
          if (laterReads.has(name)) recAndRead++;
        }

        totalActualReads += laterReads.size;
        for (const actual of laterReads) {
          if (candidateSkills.includes(actual)) actualReadsCovered++;
        }
      }

      const prec = recCount > 0 ? ((recAndRead / recCount) * 100).toFixed(1) + '%' : 'N/A';
      const rec = totalActualReads > 0 ? ((actualReadsCovered / totalActualReads) * 100).toFixed(1) + '%' : 'N/A';
      console.log(`     ${th.toFixed(1)} | ${String(recCount).padStart(13)} | ${prec.padStart(25)} | ${rec.padStart(30)}`);
    }
  }

  process.exit(0);
}

main();
