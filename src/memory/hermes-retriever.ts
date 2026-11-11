import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { resolveHermesScope, HERMES_MEMORY_TARGETS } from './hermes-scope.js';
import { isMemoryRuleLoaded, normalizeMemoryRule } from './loaded-memories.js';
import { buildMemoryQuestions } from '../jev/prompter.js';
import type { MemoryGuard, MemoryRetrievalStats } from '../types.js';

interface Row {
  id: number; project: string | null; target: string; category: string | null;
  content: string; created: string; last_referenced: string;
}
export interface RetrievalOptions {
  maxCandidates?: number;
  maxTokens?: number;
  signal?: AbortSignal;
  contextText?: string;
  loadedMemoryRules?: ReadonlySet<string> | Iterable<string>;
  /** Vector recall channel outcome. `ids` are ranked `hermes_<id>` strings; only
   * `ready` results with ids fuse into candidates. Similarity is recall, not relevance. */
  vector?: {
    status: 'ready' | 'timeout' | 'error' | 'model_mismatch' | 'unavailable' | 'disabled' | 'busy';
    latencyMs: number;
    ids?: string[];
  };
}
export interface RetrievalResult { memories: MemoryGuard[]; stats: MemoryRetrievalStats }
const categories = new Set(['correction', 'preference', 'failure', 'convention', 'tool-quirk', 'insight', 'memory']);

/** Uniform bounded sampling preserves both ends, rather than a permanent prefix quota. */
function spread<T>(items: T[], limit: number): T[] {
  if (items.length <= limit) return items;
  return Array.from({ length: limit }, (_, i) => items[Math.round(i * (items.length - 1) / (limit - 1))]);
}

/** Lexical query construction only: no topic dictionary, synonyms or semantic relevance guesses. */
export function buildMemoryQueries(task: string, extraTerms: string[] = []): string[] {
  const normalized = task.normalize('NFKC');
  const text = normalized.length <= 8192 ? normalized
    : Array.from({ length: 4 }, (_, i) => {
      const start = Math.round(i * (normalized.length - 2048) / 3);
      return normalized.slice(start, start + 2048);
    }).join(' ');
  const atoms = spread([...new Set(text.match(/[\p{L}\p{N}_./-]+/gu) ?? [])]
    .filter(term => [...term].length >= 3), 48);
  const extras = Array.isArray(extraTerms) ? spread([...new Set(extraTerms
    .filter((term): term is string => typeof term === 'string')
    .map(term => term.normalize('NFKC').trim()).filter(term => term.length >= 3 && term.length <= 32))], 6) : [];
  const quote = (term: string) => `"${term.replace(/"/g, '""')}"`;
  const trigrams = (span: string) => {
    const chars = [...span];
    return spread([...new Set(chars.slice(2).map((_, i) => chars.slice(i, i + 3).join('')))], 24);
  };
  const units = [...extras, ...atoms].flatMap(atom => {
    const basename = atom.split('/').filter(Boolean).at(-1) ?? atom;
    return basename === atom ? [atom] : [basename, atom];
  }).map(atom => {
    // Acronym boundaries as well as ordinary camelCase; no language/topic aliases.
    const stem = atom.replace(/\.[\p{Script=Latin}\p{N}]+$/u, '');
    const parts = stem.replace(/([\p{Lu}])([\p{Lu}][\p{Ll}])/gu, '$1 $2')
      .replace(/([\p{Ll}\p{N}])([\p{Lu}])/gu, '$1 $2')
      .match(/[\p{Script=Latin}\p{N}]+|[\p{Script=Han}]+|[\p{L}\p{N}]+/gu) ?? [];
    const latin = parts.filter(part => /^[\p{Script=Latin}\p{N}]+$/u.test(part) && part.length >= 3);
    const han = parts.filter(part => /^[\p{Script=Han}]+$/u.test(part)).flatMap(trigrams);
    const other = parts.filter(part => !/^[\p{Script=Latin}\p{N}]+$|^[\p{Script=Han}]+$/u.test(part) && [...part].length >= 3);
    const hanQuery = han.map(quote).join(' OR ');
    return { latin, han, other, views: [...new Set([
      hanQuery && latin.length ? `(${hanQuery}) AND (${latin.map(quote).join(' OR ')})` : '',
      ...parts.slice(1).flatMap((part, i) => /^[\p{Script=Latin}\p{N}]+$/u.test(part)
        && /^[\p{Script=Latin}\p{N}]+$/u.test(parts[i]) && `${parts[i]} ${part}`.length >= 3
        ? [quote(`${parts[i]} ${part}`)] : []).reverse(),
      hanQuery, ...latin.map(quote), ...other.map(quote),
      ...(!/^[\p{Script=Han}]+$/u.test(stem) && stem.length <= 128 ? [quote(stem)] : []),
    ].filter(Boolean))] };
  });
  // Join space-separated short Han segments (e.g. "写到 今天 的 cpa 28D 挑战" -> "写到今天的挑战")
  // so 2-character Chinese words across spaces still form 3-character FTS5 trigrams.
  const crossSpaceHan = trigrams((text.match(/\p{Script=Han}+/gu) ?? []).join(''));
  const latin = spread([...new Set(units.flatMap(unit => unit.latin))], 48);
  const han = spread([...new Set([...units.flatMap(unit => unit.han), ...crossSpaceHan])], 96);
  const queries = new Set<string>();
  // Pooled lexical views retain coverage even when precise views exceed the query cap.
  if (latin.length) queries.add(latin.map(quote).join(' OR '));
  if (han.length) queries.add(han.map(quote).join(' OR '));
  const other = spread([...new Set(units.flatMap(unit => unit.other))], 48);
  if (other.length) queries.add(other.map(quote).join(' OR '));
  // Natural-language clauses share the pooled trigram view; only lexical
  // identifiers/filenames get separate views, avoiding repeated boilerplate votes.
  const families = spread(units.filter(unit => (unit.latin.length || unit.other.length) && unit.views.length), 24);
  // One view per lexical unit per pass: a long early path cannot consume all slots.
  for (let rank = 0; rank < Math.max(0, ...families.map(unit => unit.views.length)); rank++) {
    for (const unit of families) if (unit.views[rank]) queries.add(unit.views[rank]);
  }
  return [...queries].slice(0, 32);
}

/**
 * Mechanical prefix/suffix trigram fallback for single-edit Latin typos (e.g. "commet" -> "comm" | "mmet",
 * "comit" -> "com" | "mit", "lancedp" -> "lanc" | "cedp") and dotted filenames (e.g. "session.jsonl").
 * By the pigeonhole principle, one character edit in a >=5-char word leaves either its 3-4 char prefix
 * or suffix intact. Used only when primary lexical queries find no matches in scope.
 */
export function buildTypoFallbackQueries(task: string): string[] {
  const normalized = task.normalize('NFKC').slice(0, 4096);
  const quote = (term: string) => `"${term.replace(/"/g, '""')}"`;
  const atoms = spread([...new Set(normalized.match(/[\p{L}\p{N}_./-]+/gu) ?? [])]
    .filter(term => [...term].length >= 4), 24);
  const queries = new Set<string>();
  for (const atom of atoms) {
    const base = atom.split('/').filter(Boolean).at(-1) ?? atom;
    if (base.includes('.') && base.length >= 5 && base.length <= 64) {
      queries.add(quote(base));
    }
    const words = base.match(/[A-Za-z]{5,24}/g) ?? [];
    for (const word of words) {
      const k = word.length >= 6 ? 4 : 3;
      const pre = word.slice(0, k);
      const suf = word.slice(-k);
      queries.add(pre === suf ? quote(pre) : `${quote(pre)} OR ${quote(suf)}`);
    }
  }
  return [...queries].slice(0, 8);
}

export function memoryFromRow(row: Row): MemoryGuard {
  const category = categories.has(row.category ?? '') ? row.category as MemoryGuard['category']
    : row.target === 'user' ? 'preference' : row.target === 'failure' ? 'failure' : 'memory';
  return {
    id: `hermes_${row.id}`, category, project: row.project ?? 'global',
    sourceTarget: row.target === 'memory' && row.project ? 'project' : row.target as MemoryGuard['sourceTarget'],
    title: row.content.split('\n')[0], rule: row.content,
    // Dates are selection inputs, not evidence of relevance. Do not send duplicate full bodies.
    summary: `${row.content}\n[Hermes scope=${row.project ?? 'global'}; created=${row.created}; last=${row.last_referenced}]`,
  };
}

/** Budget includes every structured Noul question and its complete memory text. */
export function boundMemoryCandidates(rows: Row[][], maxCandidates: number, maxTokens: number): {
  memories: MemoryGuard[]; retrieved: number; budgetLimited: boolean; estimatedTokens: number;
} {
  const unique = new Set<number>();
  const memories: MemoryGuard[] = [];
  let totalBytes = 2; // '{}'
  let limited = false;
  const retrieved = new Set(rows.flat().map((r) => r.id)).size;
  // Interleave lexical sources; stable IDs deduplicate complete records.
  for (let rank = 0; rank < Math.max(0, ...rows.map((r) => r.length)); rank++) {
    for (const channel of rows) {
      const row = channel[rank];
      if (!row || unique.has(row.id)) continue;
      unique.add(row.id);
      const memory = memoryFromRow(row);
      if (memories.length >= maxCandidates) { limited = true; continue; }
      const itemBytes = Buffer.byteLength(JSON.stringify(buildMemoryQuestions([memory])), 'utf8') - 2;
      const nextBytes = totalBytes + (memories.length > 0 ? 1 : 0) + itemBytes;
      if (Math.ceil(nextBytes / 2.85) > maxTokens) {
        limited = true; continue; // skip whole record, never slice a rule
      }
      memories.push(memory);
      totalBytes = nextBytes;
    }
  }
  return { memories, retrieved, budgetLimited: limited, estimatedTokens: memories.length ? Math.ceil(totalBytes / 2.85) : 0 };
}

/** Versioned read-only adapter for Hermes' memories + trigram FTS5 schema.
 * Hermes currently exports no stable extension-to-extension retrieval API. Do not import
 * private TS modules, instantiate its migration manager, or fall back to whole Markdown files.
 */
export class HermesMemoryRetriever {
  constructor(private homeDir = os.homedir()) {}


  public retrieve(task: string, projectRoot: string, options: RetrievalOptions = {}): RetrievalResult {
    const start = performance.now();
    const stats: MemoryRetrievalStats = {
      source: 'hermes-sqlite', status: 'ready', eligible: 0, retrieved: 0, candidates: 0,
      selected: 0, latencyMs: 0, estimatedTokens: 0, queries: 0, budgetLimited: false,
    };
    let db: DatabaseSync | undefined;
    try {
      if (options.signal?.aborted) { stats.status = 'cancelled'; return { memories: [], stats }; }
      const maxCandidates = Math.min(options.maxCandidates ?? 64, 254);
      const maxTokens = Math.min(options.maxTokens ?? 8000, 48000);
      if (maxCandidates <= 0 || maxTokens <= 0) { stats.status = 'disabled'; return { memories: [], stats }; }
      const scope = resolveHermesScope(projectRoot, this.homeDir);
      const file = path.join(scope.memoryDir, 'sessions.db');
      stats.project = scope.project;
      const targets = [...HERMES_MEMORY_TARGETS];
      stats.targets = [...targets];
      const targetConditions = targets.map(target => target === 'project'
        ? "(m.target = 'memory' AND m.project IS NOT NULL)" : `m.target = '${target}'`);
      const targetFilter = ` AND (${targetConditions.join(' OR ')})`;
      if (!fs.existsSync(file)) { stats.status = 'unavailable'; return { memories: [], stats }; }
      db = new DatabaseSync(file, { readOnly: true });
      db.exec('PRAGMA query_only = ON; PRAGMA busy_timeout = 0; BEGIN');
      // Refuse unknown schemas rather than pretending to support a different memory store.
      const fts = db.prepare("SELECT sql FROM sqlite_master WHERE name = 'memory_fts'").get() as { sql?: string } | undefined;
      if (!fts?.sql || !/fts5/i.test(fts.sql) || !/trigram/i.test(fts.sql)) {
        stats.status = 'unsupported'; return { memories: [], stats };
      }
      const project = scope.project;
      const count = db.prepare('SELECT count(*) AS n FROM memories').get() as { n: number };
      stats.eligible = Number(count.n);
      stats.searchable = Number((db.prepare(`SELECT count(*) AS n FROM memories m
        WHERE (1 = 1)${targetFilter}`).get() as { n: number }).n);
      // Mechanical baseline: the current request plus prior user context. Short
      // follow-ups ("continue", "fix it") still recall through earlier requests.
      const querySet = new Set<string>();
      const currentQueries = buildMemoryQueries(task);
      const contextQueries = options.contextText?.trim() ? buildMemoryQueries(options.contextText) : [];
      for (let i = 0; i < Math.max(currentQueries.length, contextQueries.length); i++) {
        if (currentQueries[i]) querySet.add(currentQueries[i]);
        if (contextQueries[i]) querySet.add(contextQueries[i]);
      }
      const queries = [...querySet].slice(0, 32);
      // Lexical document frequency gives precise views a fair chance before broad
      // boilerplate views. This orders recall only; Jev still decides applicability.
      const fusedRows = new Map<number, Row>();
      const fusedScores = new Map<number, number>();
      const matchedViews = new Map<number, Map<string, number>>();
      const guardIds = new Set<number>();
      const freqStmt = db.prepare(`
        SELECT count(*) AS n FROM memories m JOIN memory_fts ON memory_fts.rowid=m.id
        WHERE memory_fts MATCH ?${targetFilter}`);
      const channelFilters: Record<'guards' | 'lessons' | 'general', string> = {
        guards: " AND (m.category IN ('correction', 'preference') OR m.target = 'user')",
        lessons: " AND m.target = 'failure'",
        general: '',
      };
      const scopeSpecs = project === null
        ? [
          { clause: ' AND m.project IS NULL', args: [] as Array<string | number> },
          { clause: ' AND m.project IS NOT NULL', args: [] as Array<string | number> },
        ]
        : [
          { clause: ' AND m.project = ?', args: [project] as Array<string | number> },
          { clause: ' AND m.project IS NULL', args: [] as Array<string | number> },
          { clause: ' AND m.project IS NOT NULL AND m.project != ?', args: [project] as Array<string | number> },
        ];
      const activeDb = db;
      const scopeStmts = scopeSpecs.map(spec => ({
        args: spec.args,
        bm25: {
          guards: activeDb.prepare(`SELECT m.id,m.project,m.target,m.category,m.content,m.created,m.last_referenced
            FROM memories m JOIN memory_fts ON memory_fts.rowid=m.id
            WHERE memory_fts MATCH ?${spec.clause}${channelFilters.guards}${targetFilter}
            ORDER BY bm25(memory_fts), m.last_referenced DESC, m.id ASC LIMIT ?`),
          lessons: activeDb.prepare(`SELECT m.id,m.project,m.target,m.category,m.content,m.created,m.last_referenced
            FROM memories m JOIN memory_fts ON memory_fts.rowid=m.id
            WHERE memory_fts MATCH ?${spec.clause}${channelFilters.lessons}${targetFilter}
            ORDER BY bm25(memory_fts), m.last_referenced DESC, m.id ASC LIMIT ?`),
          general: activeDb.prepare(`SELECT m.id,m.project,m.target,m.category,m.content,m.created,m.last_referenced
            FROM memories m JOIN memory_fts ON memory_fts.rowid=m.id
            WHERE memory_fts MATCH ?${spec.clause}${channelFilters.general}${targetFilter}
            ORDER BY bm25(memory_fts), m.last_referenced DESC, m.id ASC LIMIT ?`),
        },
        recent: {
          guards: activeDb.prepare(`SELECT m.id,m.project,m.target,m.category,m.content,m.created,m.last_referenced
            FROM memories m JOIN memory_fts ON memory_fts.rowid=m.id
            WHERE memory_fts MATCH ?${spec.clause}${channelFilters.guards}${targetFilter}
            ORDER BY m.created DESC, m.id DESC LIMIT 4`),
          lessons: activeDb.prepare(`SELECT m.id,m.project,m.target,m.category,m.content,m.created,m.last_referenced
            FROM memories m JOIN memory_fts ON memory_fts.rowid=m.id
            WHERE memory_fts MATCH ?${spec.clause}${channelFilters.lessons}${targetFilter}
            ORDER BY m.created DESC, m.id DESC LIMIT 4`),
          general: activeDb.prepare(`SELECT m.id,m.project,m.target,m.category,m.content,m.created,m.last_referenced
            FROM memories m JOIN memory_fts ON memory_fts.rowid=m.id
            WHERE memory_fts MATCH ?${spec.clause}${channelFilters.general}${targetFilter}
            ORDER BY m.created DESC, m.id DESC LIMIT 4`),
        },
      }));
      const bm25Limit = Math.min(maxCandidates, 20);
      const recall = (queries: string[]): boolean => {
        for (const query of queries) {
          if (options.signal?.aborted) return false;
          const freq = Number((freqStmt.get(query) as { n: number }).n);
          if (!freq) continue;
          const evidence = new Map<number, number>();
          for (const channelType of ['guards', 'lessons', 'general'] as const) {
            for (const scopeStmt of scopeStmts) {
              if (options.signal?.aborted) return false;
              stats.queries++;
              const rows = scopeStmt.bm25[channelType].all(query, ...scopeStmt.args, bm25Limit) as unknown as Row[];
              // A small fresh lexical view lets later corrections compete with old
              // highly repeated records. Recency is recall diversity, not applicability.
              stats.queries++;
              const recent = scopeStmt.recent[channelType].all(query, ...scopeStmt.args) as unknown as Row[];
              const views = [rows, recent];
              for (const view of views) view.forEach((row, rank) => {
                fusedRows.set(row.id, row);
                if (channelType !== 'general') guardIds.add(row.id);
                // Overlapping category channels count once per lexical view.
                evidence.set(row.id, Math.max(evidence.get(row.id) ?? 0, 1 / (60 + rank + 1)));
              });
            }
          }
          const weight = 1 / Math.sqrt(Math.max(1, freq));
          // Correlated variants of one identifier must not accumulate unrestricted
          // votes. Retain the strongest lexical view; additional hits are not semantics.
          for (const [id, score] of evidence) {
            fusedScores.set(id, Math.max(fusedScores.get(id) ?? 0, weight * score));
            let views = matchedViews.get(id);
            if (!views) { views = new Map(); matchedViews.set(id, views); }
            views.set(query, weight * score);
          }
        }
        return true;
      };
      if (!recall(queries)) { stats.status = 'cancelled'; return { memories: [], stats }; }
      const hasProjectHit = project === null || [...fusedRows.values()].some(row => row.project === project);
      if (fusedRows.size === 0 || !hasProjectHit) {
        const typoQueries = buildTypoFallbackQueries(task).filter(q => !querySet.has(q));
        if (typoQueries.length && !recall(typoQueries)) {
          stats.status = 'cancelled';
          return { memories: [], stats };
        }
      }
      // Prefer lexical evidence per serialized byte under the fixed budget. Whole
      // long records remain eligible; they cannot monopolize recall just because
      // a consolidated entry mentions many unrelated identifiers.
      const costs = new Map([...fusedRows.values()].map(row => [row.id,
        Buffer.byteLength(JSON.stringify(buildMemoryQuestions([memoryFromRow(row)])), 'utf8')]));
      const priority = (row: Row) => fusedScores.get(row.id)! / Math.sqrt(costs.get(row.id)!);
      const priorities = new Map([...fusedRows.values()].map(row => [row.id, priority(row)]));
      const fused = [...fusedRows.values()].sort((a, b) => priorities.get(b.id)! - priorities.get(a.id)! || a.id - b.id);
      // Plan lexical-view coverage before filling remaining slots. Retrieval
      // ordering is not an applicability decision; every submitted record sees Jev.
      const covered = new Set<string>();
      const remaining = new Map(fused.map(row => [row.id, row]));
      const diversified: Row[] = [];
      // Greedy lexical-view coverage prevents many nearly identical boilerplate
      // records from spending the budget before another identifier gets one slot.
      while (remaining.size) {
        let best: Row | undefined;
        let bestScore = 0;
        for (const row of remaining.values()) {
          const benefit = [...matchedViews.get(row.id)!].reduce((sum, [view, score]) =>
            sum + (covered.has(view) ? 0 : score), 0);
          if (!benefit) continue;
          const score = benefit / Math.sqrt(costs.get(row.id)!);
          if (score > bestScore) { best = row; bestScore = score; }
        }
        if (!best) break;
        diversified.push(best); remaining.delete(best.id);
        for (const view of matchedViews.get(best.id)!.keys()) covered.add(view);
      }
      const guards = fused.filter(row => guardIds.has(row.id));
      const baselineRows = [...guards.slice(0, 1), ...diversified, ...remaining.values()];
      // Scope diversity remains a recall invariant across current-project, global,
      // and other-project memories. Interleave ranked scopes without semantic filtering.
      const fairScopes = (rows: Row[]) => {
        const currentRows = project !== null ? rows.filter(row => row.project === project) : [];
        const globalRows = rows.filter(row => row.project === null);
        const otherProjectRows = rows.filter(row => row.project !== null && row.project !== project);
        const buckets = project !== null
          ? [currentRows, globalRows, otherProjectRows]
          : [globalRows, otherProjectRows];
        const maxLen = Math.max(0, ...buckets.map(b => b.length));
        return Array.from({ length: maxLen }, (_, i) =>
          buckets.map(b => b[i]).filter((row): row is Row => !!row)).flat();
      };
      const lexical: Row[] = [];
      const lexicalSeen = new Set<number>();
      for (const row of fairScopes(baselineRows)) {
        // A row can appear both as the protected guard slot and in coverage
        // order; the ranked channel is its first position, like the old dedupe.
        if (!lexicalSeen.has(row.id)) { lexicalSeen.add(row.id); lexical.push(row); }
      }
      // Vector similarity is a second recall channel fused by reciprocal rank;
      // it never decides relevance — Jev still sees the bounded fused list.
      const vectorIds = options.vector?.status === 'ready' ? options.vector.ids ?? [] : [];
      const vectorRows: Row[] = [];
      if (vectorIds.length) {
        const numericIds = [...new Set(vectorIds
          .map(id => /^hermes_(\d+)$/.exec(id)?.[1])
          .filter((id): id is string => !!id)
          .map(Number))];
        if (numericIds.length) {
          // Reload by id across global and project memories; deleted vector ids are dropped.
          const rows = db.prepare(`SELECT m.id,m.project,m.target,m.category,m.content,m.created,m.last_referenced
            FROM memories m WHERE m.id IN (${numericIds.map(() => '?').join(',')})`)
            .all(...numericIds) as unknown as Row[];
          const byId = new Map(rows.map(row => [row.id, row]));
          for (const id of numericIds) {
            const row = byId.get(id);
            if (row) vectorRows.push(row);
          }
        }
      }
      const fairVectorRows = fairScopes(vectorRows);
      const ranked = vectorIds.length
        ? (() => {
          const scores = new Map<number, { row: Row; score: number }>();
          for (const list of [lexical, fairVectorRows]) {
            list.forEach((row, rank) => {
              const entry = scores.get(row.id) ?? { row, score: 0 };
              entry.score += 1 / (60 + rank + 1); // RRF k=60
              scores.set(row.id, entry);
            });
          }
          return [...scores.values()]
            .sort((a, b) => b.score - a.score || a.row.id - b.row.id)
            .map(entry => entry.row);
        })()
        : lexical;
      const loadedSet = options.loadedMemoryRules
        ? (options.loadedMemoryRules instanceof Set
          ? options.loadedMemoryRules
          : new Set(Array.from(options.loadedMemoryRules, r => normalizeMemoryRule(r)).filter(Boolean)))
        : undefined;
      let skippedLoaded = 0;
      const filteredRanked = loadedSet && loadedSet.size > 0
        ? ranked.filter(row => {
          if (isMemoryRuleLoaded(row.content, loadedSet)) {
            skippedLoaded++;
            return false;
          }
          return true;
        })
        : ranked;
      const bounded = boundMemoryCandidates([filteredRanked], maxCandidates, maxTokens);
      Object.assign(stats, { retrieved: ranked.length, skippedLoaded, candidates: bounded.memories.length,
        candidateIds: bounded.memories.map(memory => memory.id),
        budgetLimited: bounded.budgetLimited, estimatedTokens: bounded.estimatedTokens });
      if (!bounded.memories.length) stats.status = 'empty';
      if (options.vector) {
        const vectorIdSet = new Set(vectorIds);
        stats.vector = {
          status: options.vector.status, latencyMs: options.vector.latencyMs,
          hits: vectorRows.length,
          fused: bounded.memories.filter(memory => vectorIdSet.has(memory.id)).length,
        };
      }
      return { memories: bounded.memories, stats };
    } catch {
      stats.status = 'unavailable'; // no credentials, file content or untrusted SQLite error echo
      return { memories: [], stats };
    } finally {
      try { db?.exec('ROLLBACK'); } catch { /* may fail before BEGIN */ }
      try { db?.close(); } catch { /* release even on missing/incompatible schema */ }
      stats.latencyMs = performance.now() - start;
    }
  }
}
