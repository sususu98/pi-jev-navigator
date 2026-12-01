import type { JevNavigatorConfig, JevQuestion, JevSystemOneRequest } from '../types.js';

export const BYTES_PER_TOKEN = 2.85;
// Jev 1.13: 64K state + all questions; 32K state + the longest question.
// Retain 12.5% headroom on both dimensions; estimates are not an exact tokenizer.
export const MAX_REQUEST_TOKENS = 56000;
export const MAX_WINDOW_TOKENS = 28000;
export const MAX_CHOICE_OPTIONS = 255; // includes the none/standard sentinel
export type RoutingRequest = Omit<JevSystemOneRequest, 'model'>;

export interface CapacityLimits {
  maxRequestTokens: number;
  maxWindowTokens: number;
  maxChoiceOptions?: number;
}

/** Configured server limits with explicit estimation headroom; no model-name guessing. */
export function resolveCapacityLimits(config: JevNavigatorConfig = {}): CapacityLimits {
  const total = config.perRequestContext ?? 64000;
  const window = config.perQuestionContext ?? 32000;
  const factor = config.contextSafetyFactor ?? 0.875;
  const maxChoiceOptions = config.maxChoiceOptions ?? MAX_CHOICE_OPTIONS;
  if (!Number.isSafeInteger(total) || total <= 0 || !Number.isSafeInteger(window) || window <= 0 ||
      !Number.isSafeInteger(maxChoiceOptions) || maxChoiceOptions <= 0 ||
      !Number.isFinite(factor) || factor <= 0 || factor > 1) throw new Error('Invalid Jev context configuration');
  return { maxRequestTokens: Math.floor(total * factor), maxWindowTokens: Math.floor(window * factor), maxChoiceOptions };
}

const DEFAULT_LIMITS: CapacityLimits = { maxRequestTokens: MAX_REQUEST_TOKENS, maxWindowTokens: MAX_WINDOW_TOKENS, maxChoiceOptions: MAX_CHOICE_OPTIONS };

export interface RequestCapacityEstimate {
  totalTokens: number; windowTokens: number; stateTokens: number; longestQuestionTokens: number;
  wireBytes: number; questionCount: number;
}

/** Two independent dimensions, not one concatenated 32K context.
 * Official API docs exclude question IDs from inference. Keep model/envelope bytes
 * conservatively, but question-map keys must not cause arbitrary capacity changes.
 */
// Calibrated against /Users/sususu/models/clef-flash-FP8-Dynamic/tokenizer.json (Qwen3.5 BPE, vocab 248077)
// and joint_schema_model.py encode_record() across 6,353 Hermes memories, 198 skills, 25 CodeGraph DSLs
// and 7,589 recorded session telemetry requests.
const CLEF_ENVELOPE_TOKENS = 61; // <|im_start|>system...STATE:\n (36) + \n\nSCHEMA FIELDS:\n (7) + suffix (18)
const CLEF_FIELD_BASE_TOKENS = 33; // \nFIELD i\nID:...\nINSTRUCTION: (24) + \nALLOWED OPTIONS:\n (6) + END FIELD\n (3)
const CLEF_NOUL_DEFAULT_OPTIONS_TOKENS = 48; // 2 default true/false option lines in encode_record()
// "OPTION " + ": " + "\n" + Python json.dumps(", " / ": ") spacing overhead before option index digits
const CLEF_OPTION_BASE_TOKENS = 9;
const CLEF_ASCII_PROSE_BYTES_PER_TOKEN = 4.25;
const CLEF_DIGIT_BYTES_PER_TOKEN = 1.75;
const CLEF_PATH_PUNCT_BYTES_PER_TOKEN = 2.20;
const CLEF_NON_ASCII_BYTES_PER_TOKEN = 2.95;
const CLEF_ESCAPED_NEWLINE_TOKEN_WEIGHT = 0.58;

export function isClefModel(model: string): boolean {
  return model.toLowerCase().includes('clef');
}

function renderClefValue(value: unknown): string {
  return typeof value === 'string' ? value : JSON.stringify(value ?? '');
}

function estimateClefTextTokens(text: string): number {
  const utf8Bytes = Buffer.byteLength(text, 'utf8');
  const extraBytes = Math.max(0, utf8Bytes - text.length);
  const nonAsciiBytes = Math.min(utf8Bytes, extraBytes * 1.5);
  let digits = 0;
  let pathPunct = 0;
  let escapedNewlines = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code >= 48 && code <= 57) digits++;
    else if (code === 47 || code === 95) pathPunct++; // '/' or '_'
    else if (code === 92 && text.charCodeAt(i + 1) === 110) escapedNewlines++;
  }
  const asciiOther = Math.max(0, utf8Bytes - nonAsciiBytes - digits - pathPunct);
  return digits / CLEF_DIGIT_BYTES_PER_TOKEN
    + pathPunct / CLEF_PATH_PUNCT_BYTES_PER_TOKEN
    + asciiOther / CLEF_ASCII_PROSE_BYTES_PER_TOKEN
    + nonAsciiBytes / CLEF_NON_ASCII_BYTES_PER_TOKEN
    + escapedNewlines * CLEF_ESCAPED_NEWLINE_TOKEN_WEIGHT;
}

function estimateClefQuestionTokens(question: JevQuestion): number {
  const instrText = renderClefValue(question.instructions);
  let tokens = CLEF_FIELD_BASE_TOKENS + estimateClefTextTokens(instrText);
  if (question.type === 'noul') {
    if (!question.criteria) {
      tokens += CLEF_NOUL_DEFAULT_OPTIONS_TOKENS;
    } else {
      let idx = 0;
      for (const key of ['true', 'false'] as const) {
        tokens += CLEF_OPTION_BASE_TOKENS + String(idx++).length
          + estimateClefTextTokens(JSON.stringify({ description: question.criteria[key], option_id: key }));
      }
    }
  } else if (question.type === 'choice') {
    let idx = 0;
    for (const [key, description] of Object.entries(question.criteria)) {
      tokens += CLEF_OPTION_BASE_TOKENS + String(idx++).length
        + estimateClefTextTokens(JSON.stringify({ description, option_id: String(key) }));
    }
  } else {
    for (let i = 0; i < question.criteria.length; i++) {
      tokens += CLEF_OPTION_BASE_TOKENS + String(i).length
        + estimateClefTextTokens(JSON.stringify({ description: question.criteria[i], option_id: String(i) }));
    }
  }
  return tokens;
}

export function estimateRequestCapacity(request: RoutingRequest, model: string): RequestCapacityEstimate {
  const questions = Object.values(request.questions);
  const wireBytes = Buffer.byteLength(JSON.stringify({ model, ...request }), 'utf8');
  if (isClefModel(model)) {
    const stateTokensRaw = estimateClefTextTokens(renderClefValue(request.state));
    const envelopeTokens = CLEF_ENVELOPE_TOKENS + stateTokensRaw;
    const questionTokens = questions.map(estimateClefQuestionTokens);
    const longest = Math.max(0, ...questionTokens);
    const total = envelopeTokens + questionTokens.reduce((sum, count) => sum + count, 0);
    return {
      totalTokens: Math.ceil(total),
      windowTokens: Math.ceil(envelopeTokens + longest),
      stateTokens: Math.ceil(stateTokensRaw),
      longestQuestionTokens: Math.ceil(longest),
      wireBytes,
      questionCount: questions.length,
    };
  }
  const stateBytes = Buffer.byteLength(JSON.stringify(request.state), 'utf8');
  const questionBytes = questions.map(question => Buffer.byteLength(JSON.stringify(question), 'utf8'));
  const longest = Math.max(0, ...questionBytes);
  const envelopeBytes = Buffer.byteLength(JSON.stringify({ model, state: request.state, questions: [] }), 'utf8');
  const totalBytes = envelopeBytes + questionBytes.reduce((sum, bytes) => sum + bytes, 0)
    + Math.max(0, questions.length - 1);
  return {
    totalTokens: Math.ceil(totalBytes / BYTES_PER_TOKEN),
    windowTokens: Math.ceil((envelopeBytes + longest) / BYTES_PER_TOKEN),
    stateTokens: Math.ceil(stateBytes / BYTES_PER_TOKEN),
    longestQuestionTokens: Math.ceil(longest / BYTES_PER_TOKEN),
    wireBytes,
    questionCount: questions.length,
  };
}

export function estimateRequestTokens(request: RoutingRequest, model: string): number {
  return estimateRequestCapacity(request, model).totalTokens;
}

export function fitsRequest(request: RoutingRequest, model: string, limits: CapacityLimits = DEFAULT_LIMITS): boolean {
  const estimate = estimateRequestCapacity(request, model);
  const maxChoices = limits.maxChoiceOptions ?? MAX_CHOICE_OPTIONS;
  return estimate.totalTokens <= limits.maxRequestTokens && estimate.windowTokens <= limits.maxWindowTokens &&
    Object.values(request.questions).every((q) => q.type !== 'choice' || Object.keys(q.criteria).length <= maxChoices);
}

export function assertRequestCapacity(request: RoutingRequest, model: string, limits: CapacityLimits = DEFAULT_LIMITS): void {
  const maxChoices = limits.maxChoiceOptions ?? MAX_CHOICE_OPTIONS;
  if (!fitsRequest(request, model, limits)) throw new Error(`Jev request exceeds capacity: ${limits.maxRequestTokens / 1000}K total / ${limits.maxWindowTokens / 1000}K state + longest question safe budgets, or ${maxChoices}-choice limit`);
}

/** Split complete independent questions; only the legacy safety choice needs option partitioning. */
export function partitionCatalog(request: RoutingRequest, model: string, limits: CapacityLimits = DEFAULT_LIMITS): RoutingRequest[] {
  if (fitsRequest(request, model, limits)) return [request];
  const units: Array<{ id: string; question: JevQuestion }> = [];
  for (const [id, question] of Object.entries(request.questions)) {
    if (id === 'q3_safety_guard' && question.type === 'choice') {
      const entries = Object.entries(question.criteria).filter(([key]) => key !== 'standard_safe');
      if (!entries.length) units.push({ id, question });
      for (const [key, value] of entries) units.push({ id, question: {
        ...question, criteria: { [key]: value, standard_safe: question.criteria.standard_safe },
      } });
    } else units.push({ id, question });
  }
  const make = (items: typeof units): RoutingRequest => {
    const questions: Record<string, JevQuestion> = {};
    for (const { id, question } of items) {
      const previous = questions[id];
      questions[id] = previous?.type === 'choice' && question.type === 'choice'
        ? { ...question, criteria: { ...previous.criteria, ...question.criteria } } : question;
    }
    const state = { ...request.state };
    if (!items.some(item => item.id.startsWith('q2_skill_'))) delete state.skill_policy;
    return { state, questions };
  };
  const split = (items: typeof units): RoutingRequest[] => {
    const chunk = make(items);
    if (fitsRequest(chunk, model, limits)) return [chunk];
    if (items.length <= 1) throw new Error('Jev task or individual catalog candidate exceeds request capacity');
    const mid = Math.ceil(items.length / 2);
    return [...split(items.slice(0, mid)), ...split(items.slice(mid))];
  };
  return split(units);
}

/** Keep every overview line; repeat directory headers when a block crosses batch boundaries. */
export function partitionOverview(request: RoutingRequest, model: string, limits: CapacityLimits = DEFAULT_LIMITS): RoutingRequest[] {
  if (fitsRequest(request, model, limits)) return [request];
  const target = request.questions.q1_target_subsystem;
  if (target?.type !== 'choice') throw new Error('Jev task exceeds request capacity');
  const targetFiles = request.questions.q1_target_files;
  const ids = new Map(Object.entries(target.criteria).map(([key, directory]) => [directory, key]));
  const fileIds = targetFiles?.type === 'choice'
    ? new Map(Object.entries(targetFiles.criteria).map(([key, entry]) => [entry, key]))
    : undefined;
  const records: Array<{ directory: string; line: string; fileEntry?: string }> = [];
  let directory: string | undefined;
  for (const line of (request.state.codebase_trie_map ?? '').split('\n')) {
    const header = line.match(/^\[([^\]]+)\]$/);
    if (header) {
      directory = header[1];
      records.push({ directory, line: '' });
    } else if (directory !== undefined && line) {
      const trimmed = line.trim();
      let fileEntry: string | undefined;
      if (trimmed.includes('->')) {
        const arrowIdx = trimmed.indexOf('->');
        const fileName = trimmed.slice(0, arrowIdx).trim();
        fileEntry = directory === '.' ? fileName : `${directory}/${fileName}`;
      }
      records.push({ directory, line, fileEntry });
    }
  }
  const make = (items: typeof records): RoutingRequest => {
    const lines: string[] = [];
    const criteria: Record<string, string> = {};
    const fileCriteria: Record<string, string> = {};
    let previous: string | undefined;
    for (const item of items) {
      const id = ids.get(item.directory);
      if (!id || id === 'none_or_new') throw new Error('Unmapped overview directory');
      criteria[id] = item.directory;
      if (item.fileEntry && fileIds) {
        const fid = fileIds.get(item.fileEntry);
        if (fid && fid !== 'none_or_new') fileCriteria[fid] = item.fileEntry;
      }
      if (item.directory !== previous) lines.push(`[${item.directory}]`);
      if (item.line) lines.push(item.line);
      previous = item.directory;
    }
    criteria.none_or_new = target.criteria.none_or_new;
    const nextQuestions: Record<string, JevQuestion> = {
      ...request.questions,
      q1_target_subsystem: { ...target, criteria },
    };
    if (targetFiles?.type === 'choice') {
      fileCriteria.none_or_new = targetFiles.criteria.none_or_new;
      nextQuestions.q1_target_files = { ...targetFiles, criteria: fileCriteria };
    }
    return {
      state: { ...request.state, codebase_trie_map: lines.join('\n') },
      questions: nextQuestions,
    };
  };
  const split = (items: typeof records): RoutingRequest[] => {
    const chunk = make(items);
    if (fitsRequest(chunk, model, limits)) return [chunk];
    if (items.length <= 1) throw new Error('Jev task or individual overview record exceeds request capacity');
    const mid = Math.ceil(items.length / 2);
    return [...split(items.slice(0, mid)), ...split(items.slice(mid))];
  };
  return split(records);
}
