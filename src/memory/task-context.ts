import { stripInlineSkillBlocks } from '../skills/loaded-skills.js';

/** `anchor` marks the branch's opening request when it falls outside the recent-turn window. */
export interface TaskContextMessage { role: 'user' | 'assistant'; text: string; anchor?: boolean }
export interface TaskContextStats { turns: number; messages: number; chars: number; anchor: boolean }

const MAX_TURNS = 4;
const MAX_MESSAGES = MAX_TURNS * 2 + 1;
const MAX_MESSAGE_CHARS = 1200;
const MAX_CONTEXT_CHARS = 6000;

function clip(text: string): string {
  const value = text.trim();
  return value.length <= MAX_MESSAGE_CHARS ? value : `${value.slice(0, 600)}\n[bounded context]\n${value.slice(-560)}`;
}

/** Bound branch-local text; idempotent. Never includes system, tools, custom entries or images. */
export function boundTaskContext(messages: TaskContextMessage[] = []): TaskContextMessage[] {
  const valid = messages.filter(message => (message.role === 'user' || message.role === 'assistant')
    && typeof message.text === 'string' && message.text.trim())
    .map(message => ({ role: message.role, text: clip(message.text), ...(message.anchor === true ? { anchor: true } : {}) }));
  const anchor = valid[0]?.anchor ? valid[0] : undefined;
  const recent = valid.filter(message => !message.anchor);
  const kept = recent.slice(-(anchor ? MAX_MESSAGES - 1 : MAX_MESSAGES));
  const size = () => kept.reduce((sum, message) => sum + message.text.length, anchor?.text.length ?? 0);
  // The newest exchanges resolve references best; drop the oldest recent message first.
  while (kept.length > 1 && size() > MAX_CONTEXT_CHARS) kept.shift();
  return anchor && size() <= MAX_CONTEXT_CHARS ? [anchor, ...kept] : kept;
}

function messageText(content: unknown): string {
  return typeof content === 'string' ? content : Array.isArray(content)
    ? content.filter(part => part?.type === 'text' && typeof part.text === 'string').map(part => part.text).join('\n') : '';
}

function isMemoryMutationOnlyToolCalls(content: unknown): { hasMemoryMutation: boolean; hasOtherTool: boolean } {
  if (!Array.isArray(content)) return { hasMemoryMutation: false, hasOtherTool: false };
  let hasMemoryMutation = false;
  let hasOtherTool = false;
  for (const part of content) {
    if (!part || typeof part !== 'object' || part.type !== 'toolCall') continue;
    const name = typeof (part as { name?: unknown }).name === 'string' ? (part as { name: string }).name : '';
    const args = (part as { arguments?: Record<string, unknown> }).arguments;
    if (name === 'memory_add' || name === 'memory_replace' || name === 'memory_remove') {
      hasMemoryMutation = true;
    } else if (name === 'memory_search') {
      // neutral helper in memory-editing turns
    } else if (name === 'codemode' && args && typeof args.code === 'string') {
      const code = args.code;
      const calls = [...code.matchAll(/\btools\s*\.\s*([A-Za-z0-9_]+)\s*\(/g)].map(m => m[1]);
      if (calls.some(c => c === 'memory_add' || c === 'memory_replace' || c === 'memory_remove')) {
        hasMemoryMutation = true;
      }
      if (calls.some(c => !c.startsWith('memory_'))) {
        hasOtherTool = true;
      }
    } else {
      hasOtherTool = true;
    }
  }
  return { hasMemoryMutation, hasOtherTool };
}

/**
 * Deterministic turn selection: each user request plus that turn's final assistant text.
 * Intermediate assistant progress notes and tool traffic do not consume context slots.
 * Pure memory-mutation meta-turns (e.g. "remember this" / "delete that clause" -> memory_add/replace/remove)
 * are omitted so their echoed rule receipts do not hijack subsequent unrelated topic routing.
 */
export function collectTaskContext(entries: readonly { type?: string; message?: { role?: string; content?: unknown } }[]): TaskContextMessage[] {
  const rawTurns: Array<{ user: string; assistant?: string; hasMemoryMutation: boolean; hasOtherTool: boolean }> = [];
  for (const entry of entries) {
    const message = entry.type === 'message' ? entry.message : undefined;
    if (!message || (message.role !== 'user' && message.role !== 'assistant')) continue;
    if (message.role === 'assistant') {
      const toolInfo = isMemoryMutationOnlyToolCalls(message.content);
      if (rawTurns.length) {
        if (toolInfo.hasMemoryMutation) rawTurns[rawTurns.length - 1].hasMemoryMutation = true;
        if (toolInfo.hasOtherTool) rawTurns[rawTurns.length - 1].hasOtherTool = true;
      }
    }
    const rawText = messageText(message.content);
    const text = message.role === 'user' ? stripInlineSkillBlocks(rawText) : rawText;
    if (!text.trim()) continue;
    if (message.role === 'user') rawTurns.push({ user: text, hasMemoryMutation: false, hasOtherTool: false });
    else if (rawTurns.length) rawTurns[rawTurns.length - 1].assistant = text;
  }
  const turns = rawTurns.filter(turn => !(turn.hasMemoryMutation && !turn.hasOtherTool));
  const recent = turns.slice(-MAX_TURNS);
  const messages: TaskContextMessage[] = turns.length > MAX_TURNS ? [{ role: 'user', text: turns[0].user, anchor: true }] : [];
  for (const turn of recent) {
    messages.push({ role: 'user', text: turn.user });
    if (turn.assistant) messages.push({ role: 'assistant', text: turn.assistant });
  }
  return boundTaskContext(messages);
}

export function taskContextStats(messages: TaskContextMessage[]): TaskContextStats {
  return {
    turns: messages.filter(message => message.role === 'user' && !message.anchor).length,
    messages: messages.length,
    chars: messages.reduce((sum, message) => sum + message.text.length, 0),
    anchor: messages.some(message => message.anchor === true),
  };
}

/** Used only for routing; does not mutate messages or historical guidance. */
export function contextualRoutingTask(currentRequest: string, recentContext: TaskContextMessage[]): string {
  if (!recentContext.length) return currentRequest;
  return 'Evaluate the current_request. Recent context only resolves its references; an explicit new topic overrides old topics. An anchor item is the branch\'s opening request, relevant only if the current request continues it. Do not treat background as additional tasks.\n'
    + JSON.stringify({ current_request: currentRequest, recent_context: recentContext });
}

/**
 * Extracts bounded relative file/module paths from recent assistant toolCall arguments
 * in the active session.jsonl branch (never reading toolResult bodies, system prompts, or secrets).
 */
export function collectBranchFileSignals(
  entries: readonly { type?: string; message?: { role?: string; content?: unknown } }[],
  cwd?: string,
): string[] {
  const paths: string[] = [];
  const seen = new Set<string>();
  const prefix = cwd ? cwd.replace(/\\/g, '/').replace(/\/+$/, '') + '/' : '';
  for (let i = entries.length - 1; i >= 0 && paths.length < 6; i--) {
    const entry = entries[i];
    if (entry?.type !== 'message' || entry.message?.role !== 'assistant') continue;
    const content = entry.message.content;
    if (!Array.isArray(content)) continue;
    for (const part of content) {
      if (!part || typeof part !== 'object' || part.type !== 'toolCall') continue;
      const args = (part as { arguments?: Record<string, unknown> }).arguments;
      if (!args || typeof args !== 'object') continue;
      const candidatePaths: string[] = [];
      if (typeof args.path === 'string') candidatePaths.push(args.path);
      else if (typeof args.file_path === 'string') candidatePaths.push(args.file_path);
      else if (typeof args.code === 'string') {
        const codePathRe = /\btools\s*\.\s*(?:read|edit|write)\s*\(\s*\{[^{}]*?\bpath\s*:\s*(?:"([^"\\]*(?:\\.[^"\\]*)*)"|'([^'\\]*(?:\\.[^'\\]*)*)'|`([^`\\$]*(?:\\.[^`\\$]*)*)`)/g;
        let m: RegExpExecArray | null;
        while ((m = codePathRe.exec(args.code)) !== null) {
          const extracted = m[1] ?? m[2] ?? m[3] ?? '';
          if (extracted) candidatePaths.push(extracted);
        }
      }
      for (const rawPath of candidatePaths) {
        let clean = rawPath.trim().replace(/\\/g, '/');
        if (prefix && clean.startsWith(prefix)) clean = clean.slice(prefix.length);
        if (clean.startsWith('./')) clean = clean.slice(2);
        if (!clean || clean.startsWith('/') || clean.startsWith('..') || clean.length > 120) continue;
        if (/^[\p{L}\p{N}_./-]+$/u.test(clean) && !seen.has(clean)) {
          seen.add(clean);
          paths.push(clean);
          if (paths.length >= 6) break;
        }
      }
      if (paths.length >= 6) break;
    }
  }
  return paths;
}
