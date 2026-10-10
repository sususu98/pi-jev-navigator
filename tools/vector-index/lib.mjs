import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import * as arrow from 'apache-arrow';
import * as lancedb from '@lancedb/lancedb';

export const ENDPOINT = 'http://10.10.80.2:8888/v1/embeddings';
export const MODEL = 'unsloth/embeddinggemma-2-GGUF';
export const DIMS = 768;
export const CHUNK_SIZE = 1500;
export const CHUNK_OVERLAP = 200;
export const BATCH_SIZE = 16;
export const CONCURRENCY = 4;
export const WRITE_BATCH = 2048;
export const DOC_PREFIX = 'title: none | text: ';
export const QUERY_PREFIX = 'task: search result | query: ';

export const INDEX_ROOT = join(homedir(), '.pi', 'agent', 'jev-index');
export const DB_DIR = join(INDEX_ROOT, 'lancedb');
export const HERMES_DB = join(homedir(), '.pi', 'agent', 'pi-hermes-memory', 'sessions.db');
export const SESSIONS_ROOT = join(homedir(), '.pi', 'agent', 'sessions');
export const STAGING_DIR = join(INDEX_ROOT, 'staging');

export function getApiKey() {
  const env = process.env.EMBEDDING_API_KEY;
  if (env && env.trim()) return env.trim();
  const keyFile = join(homedir(), '.pi', 'agent', 'secrets', 'embedding.key');
  return readFileSync(keyFile, 'utf8').trim();
}

export class ModelMismatchError extends Error {}

export async function embedBatch(texts, apiKey) {
  const body = JSON.stringify({ model: MODEL, input: texts });
  const res = await fetch(ENDPOINT, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`,
    },
    body,
  });
  if (!res.ok) {
    const snippet = (await res.text().catch(() => '')).slice(0, 300);
    throw new Error(`embedding HTTP ${res.status}: ${snippet}`);
  }
  const json = await res.json();
  if (json.model !== MODEL) {
    throw new ModelMismatchError(
      `embedding server returned model "${json.model}", expected "${MODEL}" — aborting to avoid mixed vectors`,
    );
  }
  const data = json.data;
  if (!Array.isArray(data) || data.length !== texts.length) {
    throw new Error(`embedding response has ${data?.length} vectors for ${texts.length} inputs`);
  }
  const vectors = new Array(data.length);
  for (const item of data) {
    const v = item.embedding;
    if (!Array.isArray(v) || v.length !== DIMS) {
      throw new Error(`embedding dim ${v?.length} != ${DIMS}`);
    }
    let norm = 0;
    for (const x of v) {
      if (Number.isNaN(x)) throw new Error('NaN in embedding vector');
      norm += x * x;
    }
    norm = Math.sqrt(norm);
    if (norm < 0.98 || norm > 1.02) {
      throw new Error(`embedding L2 norm ${norm.toFixed(4)} outside 0.98–1.02`);
    }
    vectors[item.index] = Float32Array.from(v);
  }
  return vectors;
}

export async function embedWithRetry(texts, apiKey, retries = 3) {
  let delay = 500;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      return await embedBatch(texts, apiKey);
    } catch (err) {
      if (err instanceof ModelMismatchError) throw err;
      if (attempt === retries) throw err;
      await new Promise((r) => setTimeout(r, delay));
      delay *= 2;
    }
  }
}

export function chunkText(text) {
  if (text.length <= CHUNK_SIZE) return [text];
  const chunks = [];
  const step = CHUNK_SIZE - CHUNK_OVERLAP;
  for (let start = 0; start < text.length; start += step) {
    chunks.push(text.slice(start, start + CHUNK_SIZE));
    if (start + CHUNK_SIZE >= text.length) break;
  }
  return chunks;
}

// ---------- structural chunker (sessions): target 900, hard max 1500 ----------

const STRUCT_TARGET = 900;
const STRUCT_MAX = 1500;
const STRUCT_TINY = 450;
const OVERLAP_UNIT_MAX = 200;
const SENT_END = new Set(['。', '！', '？', '!', '?', '；', ';', '\n']);

function splitFences(text) {
  const segs = [];
  let i = 0;
  while (i < text.length) {
    const open = text.indexOf('```', i);
    if (open === -1) {
      segs.push({ code: false, text: text.slice(i) });
      break;
    }
    if (open > i) segs.push({ code: false, text: text.slice(i, open) });
    const close = text.indexOf('```', open + 3);
    if (close === -1) {
      segs.push({ code: true, text: text.slice(open) });
      break;
    }
    segs.push({ code: true, text: text.slice(open, close + 3) });
    i = close + 3;
  }
  return segs;
}

function splitSentences(p) {
  const sents = [];
  let start = 0;
  for (let k = 0; k < p.length; k++) {
    if (SENT_END.has(p[k])) {
      if (k + 1 > start) sents.push(p.slice(start, k + 1));
      start = k + 1;
    }
  }
  if (start < p.length) sents.push(p.slice(start));
  return sents;
}

function splitOversized(unit) {
  if (unit.length <= STRUCT_MAX) return [unit];
  const out = [];
  for (const line of unit.split(/(?<=\n)/)) {
    for (let k = 0; k < line.length; k += STRUCT_MAX) {
      out.push(line.slice(k, k + STRUCT_MAX));
    }
  }
  return out;
}

function structUnits(text) {
  const units = [];
  for (const seg of splitFences(text)) {
    if (seg.code) {
      units.push(...splitOversized(seg.text));
      continue;
    }
    for (const para of seg.text.split(/\n[ \t]*\n+/)) {
      if (!para.trim()) continue;
      if (para.length <= STRUCT_MAX) units.push(para);
      else for (const s of splitSentences(para)) units.push(...splitOversized(s));
    }
  }
  return units.filter((u) => u.trim().length > 0);
}

export function structChunk(text) {
  const units = structUnits(text);
  const chunks = [];
  let cur = [];
  let curLen = 0;
  const emit = () => {
    if (cur.length && cur.join('').trim()) chunks.push(cur.join('\n'));
    const last = cur[cur.length - 1];
    cur = last && last.length <= OVERLAP_UNIT_MAX ? [last] : [];
    curLen = cur.length ? cur[0].length : 0;
  };
  for (const u of units) {
    const addLen = cur.length ? curLen + 1 + u.length : u.length;
    if (cur.length === 0 || addLen <= STRUCT_TARGET || (curLen < STRUCT_TINY && addLen <= STRUCT_MAX)) {
      cur.push(u);
      curLen = addLen;
    } else {
      emit();
      // overlap unit counts toward the new chunk's budget; drop it if it
      // would push this max-size unit over the hard cap
      let uLen = cur.length ? curLen + 1 + u.length : u.length;
      if (cur.length && uLen > STRUCT_MAX) {
        cur = [];
        uLen = u.length;
      }
      cur.push(u);
      curLen = uLen;
    }
  }
  if (cur.length && cur.join('').trim()) chunks.push(cur.join('\n'));
  return chunks;
}

const REDACTIONS = [
  /sk-[A-Za-z0-9_-]{16,}/g,
  /gh[pousr]_[A-Za-z0-9]{20,}/g,
  /github_pat_[A-Za-z0-9_]{20,}/g,
  /AKIA[0-9A-Z]{16}/g,
  /xox[baprs]-[A-Za-z0-9-]{10,}/g,
  /Bearer\s+[A-Za-z0-9._~+/=-]{20,}/g,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
];

export function redactSecrets(text) {
  let out = text;
  for (const re of REDACTIONS) out = out.replace(re, '[REDACTED]');
  return out;
}

export function sha256(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

const vectorField = () =>
  new arrow.Field(
    'vector',
    new arrow.FixedSizeList(DIMS, new arrow.Field('item', new arrow.Float(arrow.Precision.SINGLE), false)),
    false,
  );

export const MEMORIES_SCHEMA = new arrow.Schema([
  new arrow.Field('id', new arrow.Utf8(), false),
  new arrow.Field('hermes_id', new arrow.Int32(), false),
  new arrow.Field('chunk_index', new arrow.Int32(), false),
  new arrow.Field('project', new arrow.Utf8(), true),
  new arrow.Field('target', new arrow.Utf8(), false),
  new arrow.Field('category', new arrow.Utf8(), true),
  new arrow.Field('created', new arrow.Utf8(), false),
  new arrow.Field('last_referenced', new arrow.Utf8(), false),
  new arrow.Field('hit_count', new arrow.Int32(), false),
  new arrow.Field('text', new arrow.Utf8(), false),
  new arrow.Field('content_hash', new arrow.Utf8(), false),
  new arrow.Field('model', new arrow.Utf8(), false),
  new arrow.Field('embedded_at', new arrow.Utf8(), false),
  vectorField(),
]);

export const SESSIONS_SCHEMA = new arrow.Schema([
  new arrow.Field('id', new arrow.Utf8(), false),
  new arrow.Field('hash', new arrow.Utf8(), false),
  new arrow.Field('kind', new arrow.Utf8(), false),
  new arrow.Field('part', new arrow.Utf8(), false),
  new arrow.Field('session_id', new arrow.Utf8(), false),
  new arrow.Field('session_file', new arrow.Utf8(), false),
  new arrow.Field('cwd', new arrow.Utf8(), true),
  new arrow.Field('project', new arrow.Utf8(), false),
  new arrow.Field('is_subagent', new arrow.Bool(), false),
  new arrow.Field('entry_id', new arrow.Utf8(), false),
  new arrow.Field('timestamp', new arrow.Utf8(), false),
  new arrow.Field('date', new arrow.Utf8(), false),
  new arrow.Field('turn_index', new arrow.Int32(), false),
  new arrow.Field('chunk_index', new arrow.Int32(), false),
  new arrow.Field('title', new arrow.Utf8(), false),
  new arrow.Field('text', new arrow.Utf8(), false),
  new arrow.Field('dup_count', new arrow.Int32(), false),
  new arrow.Field('model', new arrow.Utf8(), false),
  new arrow.Field('embedded_at', new arrow.Utf8(), false),
  vectorField(),
]);

const SCHEMAS = { memories: MEMORIES_SCHEMA, sessions: SESSIONS_SCHEMA };

export async function openDb() {
  mkdirSync(DB_DIR, { recursive: true, mode: 0o700 });
  mkdirSync(STAGING_DIR, { recursive: true, mode: 0o700 });
  return lancedb.connect(DB_DIR);
}

export async function openTable(db, name) {
  const names = await db.tableNames();
  if (names.includes(name)) return db.openTable(name);
  return db.createEmptyTable(name, SCHEMAS[name]);
}

export async function loadExisting(table) {
  const rows = await table.query().select(['id', 'content_hash', 'model']).toArray();
  const map = new Map();
  for (const r of rows) map.set(r.id, { hash: r.content_hash, model: r.model });
  return map;
}

export async function loadExistingIds(table) {
  const rows = await table.query().select(['id']).toArray();
  return new Set(rows.map((r) => r.id));
}

export async function optimizeTable(db, name) {
  const t = await db.openTable(name);
  const statLine = async () => {
    const s = await t.stats();
    const versions = (await t.listVersions()).length;
    return `fragments=${s.fragmentStats.numFragments} (small=${s.fragmentStats.numSmallFragments}) versions=${versions} rows=${s.numRows}`;
  };
  console.log(`[${name}] optimize: before ${await statLine()}`);
  const res = await t.optimize({ cleanupOlderThan: new Date() });
  console.log(`[${name}] optimize: after ${await statLine()}`, JSON.stringify(res));
}

function sqlQuote(s) {
  return `'${String(s).replace(/'/g, "''")}'`;
}

export async function deleteIds(table, ids) {
  for (let i = 0; i < ids.length; i += 500) {
    const slice = ids.slice(i, i + 500);
    await table.delete(`id IN (${slice.map(sqlQuote).join(',')})`);
  }
}

export function rowsToArrow(rows, schema) {
  return lancedb.makeArrowTable(rows, { schema });
}

export function fmtDuration(ms) {
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  return `${Math.floor(s / 60)}m${String(s % 60).padStart(2, '0')}s`;
}
