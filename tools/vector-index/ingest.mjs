import { createReadStream, readdirSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import { homedir } from 'node:os';
import { basename, join, relative, resolve } from 'node:path';
import {
  BATCH_SIZE, CONCURRENCY, WRITE_BATCH, DOC_PREFIX, MODEL,
  HERMES_DB, SESSIONS_ROOT, MEMORIES_SCHEMA, SESSIONS_SCHEMA,
  chunkText, structChunk, deleteIds, embedWithRetry, fmtDuration, getApiKey,
  loadExisting, loadExistingIds, ModelMismatchError, openDb, openTable,
  optimizeTable, redactSecrets, rowsToArrow, sha256,
} from './lib.mjs';

function parseArgs(argv) {
  const target = argv[2];
  if (!['memories', 'sessions', 'all'].includes(target)) {
    console.error('usage: node ingest.mjs memories|sessions|all [--limit N] [--dry]');
    process.exit(2);
  }
  let limit = Infinity;
  const li = argv.indexOf('--limit');
  if (li !== -1) limit = parseInt(argv[li + 1], 10);
  const dry = argv.includes('--dry');
  return { target, limit, dry };
}

function extractText(message) {
  const c = message?.content;
  if (typeof c === 'string') return c;
  if (!Array.isArray(c)) return '';
  const parts = [];
  for (const p of c) if (p?.type === 'text' && typeof p.text === 'string') parts.push(p.text);
  return parts.join('\n');
}

function entryTs(e) {
  const t = Date.parse(e?.timestamp ?? '');
  return Number.isNaN(t) ? 0 : t;
}

// ---------- memories ----------

async function ingestMemories(limit, dry, apiKey) {
  const db = new DatabaseSync(HERMES_DB, { readOnly: true });
  db.exec('PRAGMA query_only = ON');
  const rows = db
    .prepare('SELECT id, project, target, category, content, created, last_referenced, hit_count FROM memories ORDER BY id')
    .all();
  db.close();

  const candidates = [];
  for (const r of rows) {
    if (candidates.length >= limit) break;
    const content = redactSecrets(r.content);
    const hash = sha256(content);
    const texts = chunkText(content);
    candidates.push({
      key: `hermes_${r.id}`,
      texts,
      hashFor: () => hash,
      rowFor: (i) => ({
        id: `hermes_${r.id}#${i}`,
        hermes_id: r.id,
        chunk_index: i,
        project: r.project ?? null,
        target: r.target,
        category: r.category ?? null,
        created: String(r.created),
        last_referenced: String(r.last_referenced),
        hit_count: r.hit_count,
        text: texts[i],
        content_hash: hash,
        model: MODEL,
        embedded_at: new Date().toISOString(),
      }),
    });
  }

  const ldb = await openDb();
  const table = await openTable(ldb, 'memories');
  const existing = await loadExisting(table);
  const byPrefix = new Map();
  for (const rowId of existing.keys()) {
    const p = rowId.slice(0, rowId.lastIndexOf('#') + 1);
    let arr = byPrefix.get(p);
    if (!arr) byPrefix.set(p, (arr = []));
    arr.push(rowId);
  }
  const jobs = [];
  const staleIds = [];
  let skipped = 0;
  for (const rec of candidates) {
    const prefix = `${rec.key}#`;
    let allMatch = true;
    for (let i = 0; i < rec.texts.length; i++) {
      const ex = existing.get(`${prefix}${i}`);
      if (!ex || ex.hash !== rec.hashFor(i) || ex.model !== MODEL) {
        allMatch = false;
        break;
      }
    }
    if (allMatch) {
      skipped += rec.texts.length;
      continue;
    }
    const stale = byPrefix.get(prefix);
    if (stale) staleIds.push(...stale);
    for (let i = 0; i < rec.texts.length; i++) {
      jobs.push({ docInput: DOC_PREFIX + rec.texts[i], row: rec.rowFor(i) });
    }
  }
  console.log(`[memories] ${candidates.length} records, ${jobs.length} chunks to embed (${skipped} up to date, ${staleIds.length} stale)`);
  if (dry) return;
  if (staleIds.length) await deleteIds(table, staleIds);
  await embedAndWrite('memories', jobs, table, MEMORIES_SCHEMA, apiKey);
}

// ---------- sessions: parse -> intermediates ----------

function* walkJsonl(dir) {
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, ent.name);
    if (ent.isDirectory()) yield* walkJsonl(p);
    else if (ent.isFile() && ent.name.endsWith('.jsonl')) yield p;
  }
}

// items: {kind:'turn', entryId, timestamp, userText, reply}
//      | {kind:'compaction', entryId, timestamp, summary}
function parseSessionFileEntries(entries) {
  const children = new Map();
  for (const e of entries) {
    if (e.parentId == null || e.id == null) continue;
    let arr = children.get(e.parentId);
    if (!arr) children.set(e.parentId, (arr = []));
    arr.push(e);
  }
  const isUserMsg = (e) => e.type === 'message' && e.message?.role === 'user';
  const items = [];
  for (const e of entries) {
    if (isUserMsg(e)) {
      const userText = extractText(e.message);
      if (!userText.trim()) continue;
      let reply = '';
      const visited = new Set([e.id]);
      let node = e;
      for (;;) {
        const kids = (children.get(node.id) ?? []).filter((k) => !visited.has(k.id));
        if (kids.length === 0 || kids.some(isUserMsg)) break;
        kids.sort((a, b) => entryTs(b) - entryTs(a));
        const next = kids[0];
        visited.add(next.id);
        if (next.type === 'message' && next.message?.role === 'assistant') {
          const t = extractText(next.message);
          if (t.trim()) reply = t;
        }
        node = next;
      }
      items.push({ kind: 'turn', entryId: e.id, timestamp: e.timestamp ?? '', userText, reply });
    } else if (e.type === 'compaction' && typeof e.summary === 'string' && e.summary.trim()) {
      items.push({ kind: 'compaction', entryId: e.id, timestamp: e.timestamp ?? '', summary: e.summary });
    }
  }
  return items;
}

// subagent-artifacts/*_transcript.jsonl: flat {recordType:"message", runId, role,
// text, message, cwd, timestamp} lines — sequential, no entry tree.
function parseArtifactEntries(entries) {
  const msgs = [];
  let runId = null;
  let cwd = null;
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    if (e.recordType !== 'message' || !e.role) continue;
    runId ??= e.runId;
    cwd ??= e.cwd;
    msgs.push({ e, lineNo: i });
  }
  if (!runId) return null;
  const items = [];
  for (let i = 0; i < msgs.length; i++) {
    const { e, lineNo } = msgs[i];
    if (e.role !== 'user') continue;
    const userText = typeof e.text === 'string' && e.text.trim() ? e.text : extractText(e.message);
    if (!userText.trim()) continue;
    let reply = '';
    for (let j = i + 1; j < msgs.length && msgs[j].e.role !== 'user'; j++) {
      const m = msgs[j].e;
      if (m.role === 'assistant') {
        const t = (typeof m.text === 'string' && m.text.trim() && m.text) || extractText(m.message);
        if (t.trim()) reply = t;
      }
    }
    items.push({
      kind: 'turn',
      entryId: e.id ?? `artifact-${lineNo}`,
      timestamp: e.timestamp ?? '',
      userText,
      reply,
    });
  }
  return { items, sessionId: runId, cwd: cwd ?? null };
}

async function parseSessionFile(file) {
  const entries = [];
  let badLines = 0;
  const rl = createInterface({ input: createReadStream(file), crlfDelay: Infinity });
  for await (const line of rl) {
    if (!line.trim()) continue;
    try {
      entries.push(JSON.parse(line));
    } catch {
      badLines++;
    }
  }
  const sessionEntry = entries.find((e) => e.type === 'session');
  if (sessionEntry?.id) {
    return {
      items: parseSessionFileEntries(entries),
      sessionId: sessionEntry.id,
      cwd: sessionEntry.cwd ?? null,
      sessionTs: sessionEntry.timestamp ?? null,
      badLines,
    };
  }
  const art = parseArtifactEntries(entries);
  if (art) return { items: art.items, sessionId: art.sessionId, cwd: art.cwd, sessionTs: null, badLines };
  return { items: [], sessionId: null, cwd: null, sessionTs: null, badLines, noSession: true };
}

// ---------- sessions: intermediates -> titled, deduped chunk specs ----------

const HOME = homedir();

function projectOf(cwd) {
  if (!cwd) return 'unknown';
  const norm = cwd.replace(/\/+$/, '');
  if (norm === HOME) return 'home';
  return basename(norm) || 'unknown';
}

function buildSpecs(items, meta, stats) {
  const specs = [];
  let lastAnchor = null;
  let turnIndex = 0;
  const project = projectOf(meta.cwd);
  const mkSpec = (item, kind, part, turnIdx, chunkIdx, title, text) => {
    const hash = sha256(`${title}\n${text}`);
    specs.push({
      id: `s_${hash.slice(0, 32)}`,
      hash,
      kind,
      part,
      session_id: meta.sessionId,
      session_file: meta.file,
      cwd: meta.cwd ?? null,
      project,
      is_subagent: meta.isSub,
      entry_id: item.entryId,
      timestamp: item.timestamp,
      date: (item.timestamp || meta.sessionTs || '').slice(0, 10) || 'unknown',
      turn_index: turnIdx,
      chunk_index: chunkIdx,
      title,
      text,
      dup_count: 0,
      model: MODEL,
      embedded_at: new Date().toISOString(),
    });
  };

  for (const item of items) {
    const date = (item.timestamp || meta.sessionTs || '').slice(0, 10) || 'unknown';
    if (item.kind === 'compaction') {
      stats.compactions++;
      const title = `${project} | ${date} | 会话压缩摘要`;
      const texts = structChunk(redactSecrets(item.summary));
      texts.forEach((t, i) => mkSpec(item, 'compaction', 'summary', -1, i, title, t));
      continue;
    }
    const idx = turnIndex++;
    const userText = redactSecrets(item.userText);
    const reply = redactSecrets(item.reply);
    const trimU = userText.trim();
    if (!reply && trimU.length < 20) {
      stats.trivialSkipped++;
      continue;
    }
    let question;
    if (trimU.length >= 20) {
      question = trimU;
      lastAnchor = trimU;
    } else if (lastAnchor) {
      question = `${lastAnchor} / ${trimU}`;
      stats.anchored++;
    } else {
      question = trimU;
    }
    question = question.replace(/\s+/g, ' ').trim();
    if (question.length > 150) question = `${question.slice(0, 150)}…`;
    const title = `${project} | ${date} | ${question}`;

    const full = `用户: ${userText}\n助手: ${reply}`;
    if (full.length <= 1500) {
      mkSpec(item, 'turn', 'qa', idx, 0, title, full);
    } else {
      structChunk(userText).forEach((t, i) => mkSpec(item, 'turn', 'user', idx, i, title, t));
      if (reply) structChunk(reply).forEach((t, i) => mkSpec(item, 'turn', 'reply', idx, i, title, t));
    }
    stats.turns++;
  }
  return specs;
}

async function collectSessionSpecs(limit) {
  const files = [...walkJsonl(SESSIONS_ROOT)].sort();
  const stats = {
    files: 0, skippedFiles: 0, badLines: 0, turns: 0, trivialSkipped: 0,
    anchored: 0, compactions: 0, duplicatesRemoved: 0, dupedIds: 0,
  };
  const allSpecs = [];
  const t0 = Date.now();
  let lastLog = t0;
  const n = Math.min(files.length, limit);
  for (let i = 0; i < n; i++) {
    const file = resolve(files[i]);
    try {
      const { items, sessionId, cwd, sessionTs, badLines, noSession } = await parseSessionFile(file);
      stats.badLines += badLines;
      stats.files++;
      if (noSession) {
        stats.skippedFiles++;
        continue;
      }
      const isSub = relative(SESSIONS_ROOT, file).split('/').length > 2;
      const specs = buildSpecs(items, { sessionId, file, cwd, isSub, sessionTs }, stats);
      allSpecs.push(...specs);
    } catch (err) {
      stats.skippedFiles++;
      console.error(`  ! failed to parse ${file}: ${err.message}`);
    }
    if (Date.now() - lastLog > 30_000) {
      lastLog = Date.now();
      console.log(`  [parse] ${i + 1}/${n} files, ${allSpecs.length} chunks so far`);
    }
  }
  console.log(`  parsed ${stats.files} files in ${fmtDuration(Date.now() - t0)} -> ${allSpecs.length} chunks before dedup (${stats.skippedFiles} files skipped, ${stats.badLines} unparsable lines)`);

  // Content-addressed dedup: first occurrence wins. dup_count counts extra
  // occurrences seen within this run's full parse; on resume, rows already in
  // the table are skipped before embedding, so their stored dup_count reflects
  // the earlier run's parse and may undercount — acceptable per design.
  const byHash = new Map();
  for (const s of allSpecs) {
    const prev = byHash.get(s.hash);
    if (prev) {
      prev.dup_count++;
      stats.duplicatesRemoved++;
    } else {
      byHash.set(s.hash, s);
    }
  }
  const specs = [...byHash.values()];
  stats.dupedIds = specs.filter((s) => s.dup_count > 0).length;
  return { specs, stats };
}

function lenStats(specs) {
  const lens = specs.map((s) => s.text.length).sort((a, b) => a - b);
  const q = (p) => lens[Math.min(lens.length - 1, Math.floor(lens.length * p))];
  return { min: lens[0] ?? 0, p50: q(0.5), p90: q(0.9), max: lens[lens.length - 1] ?? 0 };
}

async function ingestSessions(limit, dry, apiKey) {
  const { specs, stats } = await collectSessionSpecs(limit);
  const partDist = {};
  for (const s of specs) partDist[s.part] = (partDist[s.part] ?? 0) + 1;
  const ls = lenStats(specs);
  console.log(
    `[sessions] turns=${stats.turns} compactions=${stats.compactions} trivial-skipped=${stats.trivialSkipped} ` +
      `anchor-reused=${stats.anchored}`,
  );
  console.log(
    `[sessions] chunks: ${specs.length} unique (${stats.duplicatesRemoved} duplicates removed across ${stats.dupedIds} ids) ` +
      `parts=${JSON.stringify(partDist)} len min/p50/p90/max=${ls.min}/${ls.p50}/${ls.p90}/${ls.max}`,
  );
  if (dry) return;

  const db = await openDb();
  const table = await openTable(db, 'sessions');
  const existing = await loadExistingIds(table);
  const jobs = specs
    .filter((s) => !existing.has(s.id))
    .map((s) => ({ docInput: `title: ${s.title} | text: ${s.text}`, row: s }));
  console.log(`[sessions] ${specs.length} unique chunks, ${existing.size} rows already in table, ${jobs.length} to embed`);
  await embedAndWrite('sessions', jobs, table, SESSIONS_SCHEMA, apiKey);
}

// ---------- shared embed/write ----------

async function embedAndWrite(name, jobs, table, schema, apiKey) {
  if (!jobs.length) {
    console.log(`[${name}] nothing to do`);
    return;
  }
  const t0 = Date.now();
  let done = 0;
  let written = 0;
  let lastLog = t0;
  let buffer = [];

  const flush = async () => {
    if (!buffer.length) return;
    await table.add(rowsToArrow(buffer, schema));
    written += buffer.length;
    buffer = [];
  };

  for (let off = 0; off < jobs.length; off += BATCH_SIZE * CONCURRENCY) {
    const round = jobs.slice(off, off + BATCH_SIZE * CONCURRENCY);
    const groups = [];
    for (let i = 0; i < round.length; i += BATCH_SIZE) groups.push(round.slice(i, i + BATCH_SIZE));
    try {
      await Promise.all(
        groups.map(async (g) => {
          const vecs = await embedWithRetry(g.map((j) => j.docInput), apiKey);
          for (let k = 0; k < g.length; k++) {
            buffer.push({ ...g[k].row, vector: vecs[k] });
          }
        }),
      );
    } catch (err) {
      await flush();
      if (err instanceof ModelMismatchError) {
        console.error(`[${name}] ABORT: ${err.message}. ${written} rows kept.`);
        process.exit(3);
      }
      console.error(`[${name}] ABORT after retries: ${err.message}. ${written} rows kept.`);
      process.exit(4);
    }
    done += round.length;
    if (buffer.length >= WRITE_BATCH) await flush();
    if (Date.now() - lastLog > 30_000) {
      lastLog = Date.now();
      const rate = done / ((Date.now() - t0) / 1000);
      const eta = rate > 0 ? fmtDuration(((jobs.length - done) / rate) * 1000) : '?';
      console.log(`  [embed] ${done}/${jobs.length} chunks (${rate.toFixed(1)}/s, ETA ${eta}), ${written} rows written`);
    }
  }
  await flush();
  const rate = done / ((Date.now() - t0) / 1000);
  console.log(`[${name}] DONE: ${done} chunks embedded, ${written} rows written in ${fmtDuration(Date.now() - t0)} (${rate.toFixed(1)} chunks/s)`);
}

const { target, limit, dry } = parseArgs(process.argv);
const apiKey = getApiKey();
const fullRun = limit === Infinity && !dry;
if (target === 'memories' || target === 'all') {
  await ingestMemories(limit, dry, apiKey);
}
if (target === 'sessions' || target === 'all') {
  await ingestSessions(limit, dry, apiKey);
}
if (fullRun) {
  const db = await openDb();
  const names = await db.tableNames();
  if ((target === 'sessions' || target === 'all') && names.includes('sessions')) {
    await optimizeTable(db, 'sessions');
  }
  // memories benefits from the same post-ingest compaction; safe to repeat
  if (names.includes('memories')) await optimizeTable(db, 'memories');
}
process.exit(0);
