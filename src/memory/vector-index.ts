import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { spawn, type ChildProcessByStdio } from 'node:child_process';
import type { Readable, Writable } from 'node:stream';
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
  lastSyncResult(projectRoot?: string): VectorSyncResult | undefined;
  chunkCount(projectRoot?: string): number | undefined;
}

export const VECTOR_TABLE = 'hermes_memories_v1';
export const DEFAULT_DIGUP_EXECUTABLE = '/Applications/DigUp.app/Contents/Helpers/digup';
export const DIGUP_EMBEDDING_MODEL = 'google/embeddinggemma-2';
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

/** Resolves a local `digup` helper executable path when `embeddingEndpoint` targets DigUp instead of HTTP(S). */
export function resolveDigupExecutable(endpoint: string | undefined, homeDir = os.homedir()): string | undefined {
  const trimmed = endpoint?.trim();
  if (!trimmed || /^https?:\/\//i.test(trimmed)) return undefined;
  if (trimmed === 'digup' || trimmed === 'digup://worker') return DEFAULT_DIGUP_EXECUTABLE;
  if (trimmed.startsWith('digup://')) return expandHome(trimmed.slice('digup://'.length), homeDir);
  if (trimmed.startsWith('file://')) {
    try { return fileURLToPath(trimmed); } catch { return undefined; }
  }
  if (trimmed.startsWith('/') || trimmed.startsWith('~')) return expandHome(trimmed, homeDir);
  return undefined;
}

/** Resolves the expected model id for the active endpoint (DigUp defaults to google/embeddinggemma-2). */
export function resolveEmbeddingModel(config: JevNavigatorConfig, homeDir = os.homedir()): string {
  const configured = config.embeddingModel?.trim();
  if (resolveDigupExecutable(config.embeddingEndpoint, homeDir)) {
    if (!configured || configured === DEFAULT_EMBEDDING_MODEL) return DIGUP_EMBEDDING_MODEL;
  }
  return configured || DEFAULT_EMBEDDING_MODEL;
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

/** Whether vector recall is enabled and has a usable local DigUp binary or HTTP endpoint + API key. */
export function isVectorRecallConfigured(config: JevNavigatorConfig, homeDir = os.homedir()): boolean {
  if (config.enableVectorRecall === false) return false;
  const endpoint = config.embeddingEndpoint?.trim();
  if (!endpoint) return false;
  const digupExe = resolveDigupExecutable(endpoint, homeDir);
  if (digupExe) return fs.existsSync(digupExe);
  return !!resolveEmbeddingKey(config, homeDir);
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

function isValidNormalizedVector(vector: ArrayLike<number>, dims: number): boolean {
  if (vector.length !== dims) return false;
  let norm = 0;
  for (let i = 0; i < dims; i++) {
    const value = vector[i];
    if (!Number.isFinite(value)) return false;
    norm += value * value;
  }
  norm = Math.sqrt(norm);
  return norm >= 0.98 && norm <= 1.02;
}

interface DigupReply {
  id?: number;
  ok?: boolean;
  ready?: boolean;
  error?: string;
  dim?: number;
  count?: number;
  vectors?: string;
  errors?: Array<string | null>;
  info?: { model?: string; dim?: number };
}

/**
 * Persistent `digup worker --text-only` JSON-lines client.
 * Serializes stdin/stdout requests, unrefs idle handles so one-shot scripts exit cleanly,
 * and relies on DigUp's built-in ParentWatch to reap the worker when the parent exits.
 */
class DigupWorkerClient {
  private proc?: ChildProcessByStdio<Writable, Readable, null>;
  private buffer = '';
  private nextId = 1;
  private readyInfo?: { model: string; dim: number };
  private startingPromise?: Promise<boolean>;
  private lineWaiter?: { resolve: (reply: DigupReply) => void; reject: (err: Error) => void };
  private queue: Promise<unknown> = Promise.resolve();
  private activeCount = 0;

  constructor(private readonly executable: string) {}

  private setRef(ref: boolean): void {
    if (!this.proc) return;
    if (ref) {
      this.proc.ref();
      (this.proc.stdin as any)?.ref?.();
      (this.proc.stdout as any)?.ref?.();
    } else {
      this.proc.unref();
      (this.proc.stdin as any)?.unref?.();
      (this.proc.stdout as any)?.unref?.();
    }
  }

  private resetProcess(reason = 'worker exited'): void {
    const proc = this.proc;
    this.proc = undefined;
    this.readyInfo = undefined;
    this.startingPromise = undefined;
    this.buffer = '';
    if (proc) {
      try { proc.kill(); } catch { /* already dead */ }
    }
    if (this.lineWaiter) {
      const waiter = this.lineWaiter;
      this.lineWaiter = undefined;
      waiter.reject(new Error(reason));
    }
  }

  private readNextLine(hardTimeoutMs: number): Promise<DigupReply> {
    return new Promise<DigupReply>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.lineWaiter?.resolve === wrappedResolve) {
          this.lineWaiter = undefined;
          this.resetProcess('worker hard timeout');
          reject(new Error('worker hard timeout'));
        }
      }, hardTimeoutMs);
      (timer as any)?.unref?.();

      const wrappedResolve = (reply: DigupReply) => {
        clearTimeout(timer);
        resolve(reply);
      };
      const wrappedReject = (err: Error) => {
        clearTimeout(timer);
        reject(err);
      };
      this.lineWaiter = { resolve: wrappedResolve, reject: wrappedReject };
      this.drainBuffer();
    });
  }

  private drainBuffer(): void {
    while (this.lineWaiter) {
      const newlineIdx = this.buffer.indexOf('\n');
      if (newlineIdx === -1) break;
      const line = this.buffer.slice(0, newlineIdx).trim();
      this.buffer = this.buffer.slice(newlineIdx + 1);
      if (!line) continue;
      const waiter = this.lineWaiter;
      this.lineWaiter = undefined;
      try {
        waiter.resolve(JSON.parse(line) as DigupReply);
      } catch (err) {
        waiter.reject(err instanceof Error ? err : new Error(String(err)));
      }
    }
  }

  private ensureStarted(): Promise<boolean> {
    if (this.proc && this.readyInfo) return Promise.resolve(true);
    if (this.startingPromise) return this.startingPromise;

    this.startingPromise = (async () => {
      try {
        if (!fs.existsSync(this.executable)) return false;
        const proc = spawn(this.executable, ['worker', '--text-only'], {
          stdio: ['pipe', 'pipe', 'ignore'],
        });
        this.proc = proc;
        this.buffer = '';
        proc.stdout.setEncoding('utf8');
        proc.stdout.on('data', (chunk: string) => {
          this.buffer += chunk;
          this.drainBuffer();
        });
        proc.on('error', () => this.resetProcess('worker spawn error'));
        proc.on('exit', () => this.resetProcess('worker exited'));
        proc.stdout.on('end', () => this.resetProcess('worker stdout closed'));

        if (this.activeCount === 0) this.setRef(false);
        const ready = await this.readNextLine(15_000);
        if (!ready.ready || !ready.info?.model || typeof ready.info.dim !== 'number') {
          this.resetProcess(ready.error ?? 'worker failed to initialize');
          return false;
        }
        this.readyInfo = { model: ready.info.model, dim: ready.info.dim };
        if (this.activeCount === 0) this.setRef(false);
        return true;
      } catch {
        this.resetProcess('worker initialization failed');
        return false;
      } finally {
        this.startingPromise = undefined;
      }
    })();

    return this.startingPromise;
  }

  public async warmup(timeoutMs: number, signal?: AbortSignal): Promise<VectorStatus> {
    const result = await this.withDeadline(this.ensureStarted(), timeoutMs, signal);
    if (result.timedOut) return 'timeout';
    return result.value ? 'ready' : 'error';
  }

  public async embed(
    inputs: string[],
    expectedModel: string,
    expectedDims: number,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<EmbedResult> {
    if (!inputs.length) return { status: 'ready', vectors: [] };
    const timeout = AbortSignal.timeout(timeoutMs);
    const wire = signal ? AbortSignal.any([signal, timeout]) : timeout;
    if (wire.aborted) {
      return { status: timeout.aborted ? 'timeout' : 'error', vectors: [] };
    }

    this.activeCount++;
    this.setRef(true);
    try {
      const task = this.queue.then(async (): Promise<EmbedResult> => {
        if (wire.aborted) {
          return { status: timeout.aborted ? 'timeout' : 'error', vectors: [] };
        }
        const ok = await this.ensureStarted();
        if (!ok || !this.proc || !this.readyInfo) return { status: 'error', vectors: [] };
        if (this.readyInfo.model !== expectedModel) return { status: 'model_mismatch', vectors: [] };
        if (this.readyInfo.dim !== expectedDims) return { status: 'error', vectors: [] };
        if (wire.aborted) {
          return { status: timeout.aborted ? 'timeout' : 'error', vectors: [] };
        }

        const id = this.nextId++;
        const payload = JSON.stringify({ id, op: 'text', inputs }) + '\n';
        try {
          this.proc.stdin.write(payload);
        } catch {
          this.resetProcess('worker stdin write failed');
          return { status: 'error', vectors: [] };
        }

        let reply: DigupReply;
        try {
          reply = await this.readNextLine(Math.max(timeoutMs * 4, 15_000));
        } catch {
          return { status: timeout.aborted ? 'timeout' : 'error', vectors: [] };
        }

        if (reply.id !== id || !reply.ok || typeof reply.vectors !== 'string') {
          if (reply.id !== id) this.resetProcess('worker reply out of order');
          return { status: 'error', vectors: [] };
        }
        const dim = reply.dim ?? this.readyInfo.dim;
        if (dim !== expectedDims || (reply.count !== undefined && reply.count !== inputs.length)) {
          return { status: 'error', vectors: [] };
        }
        if (Array.isArray(reply.errors) && reply.errors.some(err => err !== null && err !== undefined)) {
          return { status: 'error', vectors: [] };
        }

        const raw = Buffer.from(reply.vectors, 'base64');
        if (raw.byteLength !== inputs.length * expectedDims * 4) {
          return { status: 'error', vectors: [] };
        }
        // Copy into a 4-byte aligned ArrayBuffer before viewing as Float32Array.
        const aligned = new Uint8Array(raw.byteLength);
        aligned.set(raw);
        const allFloats = new Float32Array(aligned.buffer);
        const vectors: Float32Array[] = new Array(inputs.length);
        for (let i = 0; i < inputs.length; i++) {
          const slice = allFloats.subarray(i * expectedDims, (i + 1) * expectedDims);
          if (!isValidNormalizedVector(slice, expectedDims)) return { status: 'error', vectors: [] };
          vectors[i] = new Float32Array(slice);
        }
        return { status: 'ready', vectors };
      });

      // Keep queue chain alive regardless of errors
      this.queue = task.then(() => undefined, () => undefined);

      const raced = await this.withDeadline(task, timeoutMs, signal, timeout, wire);
      if (raced.timedOut) {
        return { status: timeout.aborted ? 'timeout' : 'error', vectors: [] };
      }
      return raced.value;
    } finally {
      this.activeCount = Math.max(0, this.activeCount - 1);
      if (this.activeCount === 0) this.setRef(false);
    }
  }

  private withDeadline<T>(
    promise: Promise<T>,
    timeoutMs: number,
    signal?: AbortSignal,
    existingTimeout?: AbortSignal,
    existingWire?: AbortSignal,
  ): Promise<{ timedOut: false; value: T } | { timedOut: true }> {
    const timeout = existingTimeout ?? AbortSignal.timeout(timeoutMs);
    const wire = existingWire ?? (signal ? AbortSignal.any([signal, timeout]) : timeout);
    if (wire.aborted) return Promise.resolve({ timedOut: true });
    return new Promise((resolve) => {
      const onAbort = () => resolve({ timedOut: true });
      wire.addEventListener('abort', onAbort, { once: true });
      promise.then(
        (value) => {
          wire.removeEventListener('abort', onAbort);
          resolve({ timedOut: false, value });
        },
        () => {
          wire.removeEventListener('abort', onAbort);
          resolve({ timedOut: true });
        },
      );
    });
  }

  public close(): void {
    if (this.proc && !this.proc.killed) {
      try { this.proc.stdin.write(JSON.stringify({ id: 0, op: 'quit' }) + '\n'); } catch { /* ignore */ }
    }
    this.resetProcess('closed');
  }
}

const digupWorkers = new Map<string, DigupWorkerClient>();

function getDigupWorker(executable: string): DigupWorkerClient {
  let client = digupWorkers.get(executable);
  if (!client) {
    client = new DigupWorkerClient(executable);
    digupWorkers.set(executable, client);
  }
  return client;
}

/** Stops any cached `digup worker` child processes (useful in tests or shutdown). */
export function closeAllDigupWorkers(): void {
  for (const worker of digupWorkers.values()) worker.close();
  digupWorkers.clear();
}

async function embedTexts(
  texts: string[],
  transport: typeof fetch,
  config: JevNavigatorConfig,
  apiKey: string | undefined,
  secrets: string[],
  timeoutMs: number,
  homeDir: string,
  signal?: AbortSignal,
): Promise<EmbedResult> {
  const model = resolveEmbeddingModel(config, homeDir);
  const dims = config.embeddingDims ?? DEFAULT_EMBEDDING_DIMS;
  // Redaction happens before any text leaves the caller.
  const input = texts.map(text =>
    redactSensitive(redactSecretPatterns(text), secrets) as string);

  const digupExe = resolveDigupExecutable(config.embeddingEndpoint, homeDir);
  if (digupExe) {
    return getDigupWorker(digupExe).embed(input, model, dims, timeoutMs, signal);
  }

  const timeout = AbortSignal.timeout(timeoutMs);
  const wire = signal ? AbortSignal.any([signal, timeout]) : timeout;
  try {
    const response = await transport(config.embeddingEndpoint!.trim(), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${apiKey ?? ''}`,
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
      if (!Array.isArray(vector) || !isValidNormalizedVector(vector, dims)) return { status: 'error', vectors: [] };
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

  private readPersistedSyncState(projectRoot: string): VectorSyncResult | undefined {
    try {
      const statePath = path.join(this.dbDir(projectRoot).dir, '.sync-state.json');
      if (!fs.existsSync(statePath)) return undefined;
      const parsed = JSON.parse(fs.readFileSync(statePath, 'utf8')) as Partial<VectorSyncResult>;
      if (typeof parsed.status !== 'string' || typeof parsed.finishedAt !== 'string' || typeof parsed.chunks !== 'number') {
        return undefined;
      }
      return {
        status: parsed.status as VectorStatus,
        added: Number(parsed.added ?? 0),
        deleted: Number(parsed.deleted ?? 0),
        chunks: Number(parsed.chunks),
        latencyMs: Number(parsed.latencyMs ?? 0),
        finishedAt: parsed.finishedAt,
      };
    } catch { return undefined; }
  }

  private writePersistedSyncState(dir: string, state: VectorSyncResult): void {
    try {
      const statePath = path.join(dir, '.sync-state.json');
      const tmpPath = path.join(dir, `.sync-state.${process.pid}.${Date.now()}.tmp`);
      fs.writeFileSync(tmpPath, JSON.stringify(state) + '\n', { mode: 0o600 });
      fs.renameSync(tmpPath, statePath);
    } catch { /* best-effort observability only */ }
  }

  public lastSyncResult(projectRoot?: string): VectorSyncResult | undefined {
    if (this.lastSync) return this.lastSync;
    return projectRoot ? this.readPersistedSyncState(projectRoot) : undefined;
  }

  public chunkCount(projectRoot?: string): number | undefined {
    if (this.indexChunks !== undefined) return this.indexChunks;
    return projectRoot ? this.readPersistedSyncState(projectRoot)?.chunks : undefined;
  }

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
    if (!isVectorRecallConfigured(config, this.homeDir)) return done('disabled');
    const apiKey = resolveEmbeddingKey(config, this.homeDir);
    const deps = await this.loadDeps();
    if (!deps) return done('unavailable');
    const { dir, project } = this.dbDir(projectRoot);
    if (!fs.existsSync(dir)) return done('unavailable');
    // Query embedding runs concurrently with opening (or reusing) the table.
    const embeddedPromise = embedTexts([QUERY_PREFIX + queryText], this.transport, config, apiKey,
      options.secrets ?? [], Math.min(config.embeddingTimeoutMs ?? DEFAULT_EMBEDDING_TIMEOUT_MS, 3000),
      this.homeDir, options.signal);
    const tablePromise = this.openTableHandle(deps, dir).catch((): undefined => undefined);
    const [table, embedded] = await Promise.all([tablePromise, embeddedPromise]);
    if (!table) return done('unavailable');
    if (embedded.status !== 'ready') return done(embedded.status);
    if (options.signal?.aborted) return done('error');
    const limit = Math.min(config.vectorCandidateLimit ?? DEFAULT_VECTOR_LIMIT, 128);
    try {
      const vec = Array.from(embedded.vectors[0]);
      const interleave = (schedule: Array<Array<{ hermes_id: number }>>): Array<{ hermes_id: number }> => {
        const uniqueBuckets = [...new Set(schedule)];
        const cursors = new Map(uniqueBuckets.map(b => [b, 0]));
        const total = uniqueBuckets.reduce((sum, b) => sum + b.length, 0);
        const out: Array<{ hermes_id: number }> = [];
        while (out.length < total) {
          let progressed = false;
          for (const bucket of schedule) {
            const idx = cursors.get(bucket)!;
            if (idx < bucket.length) {
              out.push(bucket[idx]);
              cursors.set(bucket, idx + 1);
              progressed = true;
            }
          }
          if (!progressed) break;
        }
        return out;
      };
      let rows: Array<{ hermes_id: number }>;
      if (project) {
        const [projectRows, globalRows, otherProjectRows] = await Promise.all([
          table.query().nearestTo(vec).where(`project = ${sqlQuote(project)}`).limit(limit).select(['id', 'hermes_id', '_distance']).toArray() as Promise<Array<{ hermes_id: number }>>,
          table.query().nearestTo(vec).where('project IS NULL').limit(limit).select(['id', 'hermes_id', '_distance']).toArray() as Promise<Array<{ hermes_id: number }>>,
          table.query().nearestTo(vec).where(`project IS NOT NULL AND project != ${sqlQuote(project)}`).limit(limit).select(['id', 'hermes_id', '_distance']).toArray() as Promise<Array<{ hermes_id: number }>>,
        ]);
        // Match Helper-retriever 2:2:1 interleaving so current-project and global
        // vectors get priority slots while preserving cross-project recall.
        rows = interleave([projectRows, globalRows, projectRows, globalRows, otherProjectRows]);
      } else {
        const [globalRows, projectRows] = await Promise.all([
          table.query().nearestTo(vec).where('project IS NULL').limit(limit).select(['id', 'hermes_id', '_distance']).toArray() as Promise<Array<{ hermes_id: number }>>,
          table.query().nearestTo(vec).where('project IS NOT NULL').limit(limit).select(['id', 'hermes_id', '_distance']).toArray() as Promise<Array<{ hermes_id: number }>>,
        ]);
        rows = interleave([globalRows, globalRows, projectRows]);
      }
      const seen = new Set<number>();
      const ids: string[] = [];
      for (const row of rows) {
        if (seen.has(row.hermes_id)) continue;
        seen.add(row.hermes_id);
        ids.push(`hermes_${row.hermes_id}`);
        if (ids.length >= limit) break;
      }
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
    if (!isVectorRecallConfigured(config, this.homeDir)) return record('disabled');
    const apiKey = resolveEmbeddingKey(config, this.homeDir);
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
      const model = resolveEmbeddingModel(config, this.homeDir);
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
      let table: LanceTable;
      if ((await db.tableNames()).includes(VECTOR_TABLE)) {
        const opened = await db.openTable(VECTOR_TABLE);
        const existingSchema = await opened.schema();
        const vecField = existingSchema.fields.find((f: { name: string }) => f.name === 'vector') as { type?: { listSize?: number } } | undefined;
        const existingDims = vecField?.type?.listSize;
        if (typeof existingDims === 'number' && existingDims !== dims) {
          await db.dropTable(VECTOR_TABLE);
          table = await db.createEmptyTable(VECTOR_TABLE, schema);
        } else {
          table = opened;
        }
      } else {
        table = await db.createEmptyTable(VECTOR_TABLE, schema);
      }

      const existing = new Map<string, { hash: string; model: string; project: string | null; hermesId: number }>();
      const stored: Array<{ id: string; hermes_id: number; project: string | null; source_hash: string; model: string }> =
        await table.query().select(['id', 'hermes_id', 'project', 'source_hash', 'model']).toArray();
      for (const row of stored) {
        existing.set(row.id, { hash: row.source_hash, model: row.model, project: row.project ?? null, hermesId: row.hermes_id });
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
        if (!spec || spec.hash !== row.hash || row.model !== model || (spec.project ?? null) !== row.project) stale.add(id);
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
      const digupExe = resolveDigupExecutable(config.embeddingEndpoint, this.homeDir);
      if (!missing.length && digupExe) {
        const warmStatus = await getDigupWorker(digupExe).warmup(SYNC_BATCH_TIMEOUT_MS, options.signal);
        if (warmStatus !== 'ready') failed = warmStatus;
      }
      let cursor = 0;
      const embeddedAt = new Date().toISOString();
      const workerCount = digupExe ? 1 : EMBED_CONCURRENCY;
      const worker = async () => {
        while (cursor < missing.length && !failed && !options.signal?.aborted) {
          const batch = missing.slice(cursor, cursor += EMBED_BATCH);
          const result = await embedTexts(batch.map(spec => DOC_PREFIX + spec.text),
            this.transport, config, apiKey, secrets, SYNC_BATCH_TIMEOUT_MS, this.homeDir, options.signal);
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
      await Promise.all(Array.from({ length: workerCount }, () => worker()));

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
      const result = record(failed ?? (options.signal?.aborted ? 'error' : 'ready'), added, deleted);
      if (result.status === 'ready') this.writePersistedSyncState(dir, result);
      return result;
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
