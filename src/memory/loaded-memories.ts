import { NAVIGATION_TAIL_ENTRY } from '../injector/tail-ledger.js';

const CATEGORY_PREFIX_RE = /^(?:\[(?:correction|preference|failure|convention|tool-quirk|insight|memory)\]\s*)+/i;
const HERMES_SCOPE_FOOTER_RE = /\n\[Hermes scope=[^\]\n]+\]/g;
const HERMES_FAILED_SUFFIX_RE = /\s+—\s+Failed:\s+[\s\S]*$/;

export function normalizeMemoryRule(raw: string): string {
  if (typeof raw !== 'string') return '';
  let text = raw.normalize('NFKC').trim();
  text = text.replace(HERMES_SCOPE_FOOTER_RE, '');
  text = text.replace(CATEGORY_PREFIX_RE, '');
  text = text.replace(HERMES_FAILED_SUFFIX_RE, '');
  text = text.replace(/`/g, '');
  return text.replace(/\s+/g, ' ').trim();
}

function parseArgumentsObject(argumentsPayload: unknown): Record<string, unknown> | undefined {
  if (!argumentsPayload) return undefined;
  if (typeof argumentsPayload === 'object' && argumentsPayload !== null) {
    return argumentsPayload as Record<string, unknown>;
  }
  if (typeof argumentsPayload === 'string') {
    try {
      const parsed = JSON.parse(argumentsPayload);
      if (parsed && typeof parsed === 'object') return parsed as Record<string, unknown>;
    } catch {
      return undefined;
    }
  }
  return undefined;
}

function unescapeJsString(raw: string, quote: string): string {
  if (quote === '"') {
    try {
      return JSON.parse(`"${raw}"`);
    } catch {
      // fall through
    }
  }
  return raw
    .replace(/\\n/g, '\n')
    .replace(/\\r/g, '\r')
    .replace(/\\t/g, '\t')
    .replace(/\\"/g, '"')
    .replace(/\\'/g, "'")
    .replace(/\\`/g, '`')
    .replace(/\\\\/g, '\\');
}

/**
 * Extract memory content written by a direct `memory_add` / `memory_replace` toolCall
 * or a `codemode` script invoking `tools.memory_add({ ... content: "..." })` /
 * `tools.memory_replace({ ... content: "..." })`.
 */
export function extractMemoryMutationContents(part: { name?: unknown; arguments?: unknown }): string[] {
  const args = parseArgumentsObject(part.arguments);
  if (!args) return [];
  if (part.name === 'memory_add' || part.name === 'memory_replace') {
    const content = typeof args.content === 'string' ? args.content.trim() : '';
    return content ? [content] : [];
  }
  if (part.name === 'codemode' && typeof args.code === 'string') {
    const results: string[] = [];
    const callRe = /\btools\s*\.\s*(?:memory_add|memory_replace)\s*\(\s*\{([\s\S]*?)\}\s*\)/g;
    let match: RegExpExecArray | null;
    while ((match = callRe.exec(args.code)) !== null) {
      const body = match[1] ?? '';
      const contentRe = /\bcontent\s*:\s*(?:"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)'|`((?:[^`\\$]|\\.)*)`)/g;
      let cm: RegExpExecArray | null;
      while ((cm = contentRe.exec(body)) !== null) {
        const quote = cm[1] !== undefined ? '"' : cm[2] !== undefined ? "'" : '`';
        const raw = cm[1] ?? cm[2] ?? cm[3] ?? '';
        const decoded = unescapeJsString(raw, quote).trim();
        if (decoded) results.push(decoded);
      }
    }
    return results;
  }
  return [];
}

/**
 * Extract individual memory guard rules from a formatted TailInjector guidance string.
 */
export function extractMemoryRulesFromGuidance(guidance: string): string[] {
  if (typeof guidance !== 'string' || !guidance.includes('• Active Memory Guard:')) return [];
  const marker = '• Active Memory Guard:';
  const start = guidance.indexOf(marker);
  if (start < 0) return [];
  const after = guidance.slice(start + marker.length);
  const endMatch = /\n(?:• |---\s*$)/.exec(after);
  const section = (endMatch ? after.slice(0, endMatch.index) : after).trim();
  if (!section) return [];

  const rules: string[] = [];
  // Split by Hermes metadata footers first when present
  const segments = section.split(/\n\[Hermes scope=[^\]\n]+\]\s*/);
  for (const segment of segments) {
    const trimmed = segment.trim();
    if (!trimmed) continue;
    // A segment may also contain multiple non-Hermes guard lines starting with "  [category] "
    const subParts = trimmed.split(/\n(?=\s*\[(?:correction|preference|failure|convention|tool-quirk|insight|memory)\]\s+)/i);
    for (const sub of subParts) {
      const norm = normalizeMemoryRule(sub);
      if (norm) rules.push(norm);
    }
  }
  return rules;
}

function toolResultFailed(msg: any): boolean {
  if (!msg || msg.isError === true) return true;
  const text = typeof msg.content === 'string'
    ? msg.content
    : Array.isArray(msg.content)
      ? msg.content.filter((p: any) => p?.type === 'text' && typeof p.text === 'string').map((p: any) => p.text).join('\n')
      : '';
  if (!text) return false;
  if (/^Script failed\b/m.test(text) || /"success"\s*:\s*false\b/.test(text)) return true;
  return false;
}

/**
 * Derive from the active session branch (after the latest compaction entry) the set of
 * normalized memory rules already present in the active context:
 * 1. Memory guards frozen in `jev-navigation-tail-v1` entries bound to active user messages.
 * 2. Memory rules written by successful `memory_add` / `memory_replace` tool calls.
 */
export function collectLoadedMemoryRules(entries: readonly any[]): Set<string> {
  let startIndex = 0;
  for (let i = entries.length - 1; i >= 0; i--) {
    if (entries[i]?.type === 'compaction') {
      startIndex = i + 1;
      break;
    }
  }
  const active = entries.slice(startIndex);
  const loaded = new Set<string>();

  const activeUserIds = new Set<string>();
  for (const entry of active) {
    if (entry?.type === 'message' && entry.message?.role === 'user' && typeof entry.id === 'string') {
      activeUserIds.add(entry.id);
    }
  }

  // First wire decision per userEntryId wins, matching NavigationTailLedger.replay
  const seenTailUsers = new Set<string>();
  for (const entry of active) {
    if (entry?.type !== 'custom' || entry.customType !== NAVIGATION_TAIL_ENTRY) continue;
    const data = entry.data;
    if (!data || typeof data !== 'object' || typeof data.guidance !== 'string') continue;
    const uid = typeof data.userEntryId === 'string' ? data.userEntryId : '';
    if (uid) {
      if (activeUserIds.size > 0 && !activeUserIds.has(uid)) continue;
      if (seenTailUsers.has(uid)) continue;
      seenTailUsers.add(uid);
    }
    for (const rule of extractMemoryRulesFromGuidance(data.guidance)) {
      if (rule) loaded.add(rule);
    }
  }

  const toolCalls = new Map<string, string[]>();
  for (const entry of active) {
    if (entry?.type !== 'message') continue;
    const msg = entry.message;
    if (!msg || msg.role !== 'assistant' || !Array.isArray(msg.content)) continue;
    for (const part of msg.content) {
      if (part && typeof part === 'object' && part.type === 'toolCall' && typeof part.id === 'string') {
        const contents = extractMemoryMutationContents(part);
        if (contents.length > 0) {
          toolCalls.set(part.id, contents.map(normalizeMemoryRule).filter(Boolean));
        }
      }
    }
  }

  for (const entry of active) {
    if (entry?.type !== 'message') continue;
    const msg = entry.message;
    if (!msg || msg.role !== 'toolResult') continue;
    const callId = msg.toolCallId || msg.tool_call_id;
    if (callId && toolCalls.has(callId) && !toolResultFailed(msg)) {
      for (const normalized of toolCalls.get(callId) ?? []) {
        if (normalized) loaded.add(normalized);
      }
    }
  }

  return loaded;
}

export function isMemoryRuleLoaded(
  rule: string,
  loadedRules: ReadonlySet<string> | undefined,
): boolean {
  if (!loadedRules || loadedRules.size === 0) return false;
  const normalized = normalizeMemoryRule(rule);
  if (!normalized) return false;
  return loadedRules.has(normalized);
}
