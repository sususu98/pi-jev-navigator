import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';

export function normalizeSkillPath(
  rawPath: string,
  cwd: string = process.cwd(),
  homeDir: string = os.homedir()
): string {
  let p = rawPath.trim();
  if (p === '~') {
    p = homeDir;
  } else if (p.startsWith('~/') || p.startsWith('~\\')) {
    p = path.join(homeDir, p.slice(2));
  } else if (path.isAbsolute(p)) {
    p = path.resolve(p);
  } else {
    p = path.resolve(cwd, p);
  }
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(cwd, p);
  }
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

function extractBashSkillReads(command: string): string[] {
  if (!command || !/skill\.md/i.test(command)) return [];
  const results: string[] = [];
  const cmdRe = /\b(?:cat|head|sed)\b[^\n;|&]*?(?:(?:"([^"\n]*?\/SKILL\.md)"|'([^'\n]*?\/SKILL\.md)')|([\w.~/@+-][\w.~/@+-]*?\/SKILL\.md))/gi;
  let m: RegExpExecArray | null;
  while ((m = cmdRe.exec(command)) !== null) {
    const raw = (m[1] ?? m[2] ?? m[3] ?? '').trim();
    if (raw && !raw.includes('*')) results.push(raw);
  }
  return results;
}

/**
 * Extract SKILL.md paths read by a direct `read` / `bash` toolCall or a `codemode`
 * script invoking `tools.read(...)` (including array/variable literal patterns) or `tools.bash(...)`.
 */
function extractSkillReadPaths(part: { name?: unknown; arguments?: unknown }): string[] {
  const args = parseArgumentsObject(part.arguments);
  if (!args) return [];
  if (part.name === 'read') {
    const p = typeof args.path === 'string' ? args.path.trim() : '';
    return /skill\.md$/i.test(p) ? [p] : [];
  }
  if (part.name === 'bash') {
    return typeof args.command === 'string' ? extractBashSkillReads(args.command) : [];
  }
  if (part.name === 'codemode' && typeof args.code === 'string') {
    const results = new Set<string>();
    // 1. Direct tools.read({ ... path: "..." | '...' | `...` ... }) without bridging across '}'
    const readCallRe = /\btools\s*\.\s*read\s*\(\s*\{[^{}]*?\bpath\s*:\s*(?:"([^"\\]*(?:\\.[^"\\]*)*)"|'([^'\\]*(?:\\.[^'\\]*)*)'|`([^`\\$]*(?:\\.[^`\\$]*)*)`)/g;
    let m: RegExpExecArray | null;
    while ((m = readCallRe.exec(args.code)) !== null) {
      const raw = (m[1] ?? m[2] ?? m[3] ?? '').trim();
      if (raw && /skill\.md$/i.test(raw)) results.add(raw);
    }
    // 2. Array/variable literal patterns only when tools.read is called with a variable or shorthand { path }
    const hasDynamicRead = /\btools\s*\.\s*read\s*\(\s*(?:\{[^{}]*?\bpath\s*(?:,|\}|:\s*[A-Za-z_$])|[A-Za-z_$])/.test(args.code);
    if (hasDynamicRead) {
      const withoutMutations = args.code
        .replace(/\/\*[\s\S]*?\*\/|^\s*\/\/.*$/gm, '')
        .replace(/\btools\s*\.\s*(?:write|edit|bash)\s*\(\s*\{[^{}]*\}\s*\)/g, '');
      const strLiteralRe = /(?:"([^"\\\n]*?\/SKILL\.md)"|'([^'\\\n]*?\/SKILL\.md)'|`([^`\\$\n]*?\/SKILL\.md)`)/gi;
      while ((m = strLiteralRe.exec(withoutMutations)) !== null) {
        const raw = (m[1] ?? m[2] ?? m[3] ?? '').trim();
        if (raw && !raw.includes('*')) results.add(raw);
      }
    }
    // 3. Embedded tools.bash cat/head/sed SKILL.md reads
    if (/\btools\s*\.\s*bash\s*\(/.test(args.code)) {
      for (const p of extractBashSkillReads(args.code)) results.add(p);
    }
    return [...results];
  }
  return [];
}

/**
 * Extract SKILL.md paths from inline `<skill name="..." location="...">` blocks
 * expanded when a user explicitly invokes `/skill`.
 */
export function extractInlineSkillPaths(text: string): string[] {
  if (!text || !text.includes('<skill')) return [];
  const results: string[] = [];
  const tagRe = /<skill\b[^>]*\blocation=(?:"([^"]+)"|'([^']+)')/gi;
  let m: RegExpExecArray | null;
  while ((m = tagRe.exec(text)) !== null) {
    const raw = (m[1] ?? m[2] ?? '').trim();
    if (raw) results.push(raw);
  }
  return results;
}

/**
 * Replace expanded inline `<skill ... location="...">...body...</skill>` blocks with a
 * compact 1-line marker strictly for local routing/recall copies, preventing 15-25KB
 * SKILL.md bodies from bloating FTS5 trigram queries, embeddings, and Jev state tokens.
 * Never used to mutate wire messages or persisted transcripts.
 */
export function stripInlineSkillBlocks(text: string): string {
  if (!text || !text.includes('<skill')) return text;
  return text.replace(
    /<skill\b([^>]*\blocation=(?:"[^"]+"|'[^']+')[^>]*)>(?:(?!<skill\b[^>]*\blocation=)[\s\S])*<\/skill>/gi,
    (_full, attrs: string) => {
      const nameMatch = /\bname=(?:"([^"]+)"|'([^']+)')/i.exec(attrs);
      const name = nameMatch ? (nameMatch[1] ?? nameMatch[2] ?? '').trim() : '';
      return name ? `[Invoked skill: ${name}]` : '[Invoked skill]';
    }
  ).trim();
}

/**
 * Derive from the session branch the set of SKILL.md files successfully read
 * (or explicitly expanded via inline `<skill location="...">` blocks)
 * after the latest compaction entry.
 */
export function collectLoadedSkillPaths(
  entries: readonly any[],
  cwd: string = process.cwd(),
  homeDir: string = os.homedir()
): Set<string> {
  let startIndex = 0;
  for (let i = entries.length - 1; i >= 0; i--) {
    if (entries[i]?.type === 'compaction') {
      startIndex = i + 1;
      break;
    }
  }
  const active = entries.slice(startIndex);
  const toolCalls = new Map<string, string[]>(); // toolCallId -> normalizedPaths

  for (const entry of active) {
    if (entry?.type !== 'message') continue;
    const msg = entry.message;
    if (!msg || msg.role !== 'assistant' || !Array.isArray(msg.content)) continue;
    for (const part of msg.content) {
      if (part && typeof part === 'object' && part.type === 'toolCall' && typeof part.id === 'string') {
        const rawPaths = extractSkillReadPaths(part);
        if (rawPaths.length > 0) {
          toolCalls.set(part.id, rawPaths.map((rawPath) => normalizeSkillPath(rawPath, cwd, homeDir)));
        }
      }
    }
  }

  const loaded = new Set<string>();
  for (const entry of active) {
    if (entry?.type !== 'message') continue;
    const msg = entry.message;
    if (!msg) continue;
    if (msg.role === 'user') {
      const userText = typeof msg.content === 'string'
        ? msg.content
        : Array.isArray(msg.content)
          ? msg.content.filter((p: any) => p?.type === 'text' && typeof p.text === 'string').map((p: any) => p.text).join('\n')
          : '';
      for (const rawPath of extractInlineSkillPaths(userText)) {
        loaded.add(normalizeSkillPath(rawPath, cwd, homeDir));
      }
      continue;
    }
    if (msg.role !== 'toolResult') continue;
    const callId = msg.toolCallId || msg.tool_call_id;
    if (callId && toolCalls.has(callId) && msg.isError !== true) {
      for (const normalized of toolCalls.get(callId) ?? []) {
        loaded.add(normalized);
      }
    }
  }
  return loaded;
}

export interface SkillOutcome {
  recommendedSkills: string[];
  readSkills: string[];
  followed: string[];
  unrecommendedReads: string[];
}

/**
 * Compute skill follow-through and unrecommended reads for a run by comparing
 * normalized SKILL.md paths (recommended activatedSkills[].path vs read paths),
 * then reporting canonical skill names.
 */
export function computeSkillOutcome(
  entries: readonly any[],
  startEntryId: string | undefined | null,
  recommended: Array<{ name: string; path?: string }>,
  cwd: string = process.cwd(),
  homeDir: string = os.homedir()
): SkillOutcome {
  let runEntries = entries;
  if (startEntryId) {
    const idx = entries.findIndex((e) => e?.id === startEntryId);
    if (idx >= 0) runEntries = entries.slice(idx + 1);
  } else {
    let lastUserIdx = -1;
    for (let i = entries.length - 1; i >= 0; i--) {
      if (entries[i]?.type === 'message' && entries[i]?.message?.role === 'user') {
        lastUserIdx = i;
        break;
      }
    }
    if (lastUserIdx >= 0) runEntries = entries.slice(lastUserIdx + 1);
  }

  const toolCalls = new Map<string, string[]>(); // toolCallId -> rawPaths
  for (const entry of runEntries) {
    if (entry?.type !== 'message') continue;
    const msg = entry.message;
    if (!msg || msg.role !== 'assistant' || !Array.isArray(msg.content)) continue;
    for (const part of msg.content) {
      if (part && typeof part === 'object' && part.type === 'toolCall' && typeof part.id === 'string') {
        const rawPaths = extractSkillReadPaths(part);
        if (rawPaths.length > 0) {
          toolCalls.set(part.id, rawPaths);
        }
      }
    }
  }

  const successfulReads: string[] = [];
  for (const entry of runEntries) {
    if (entry?.type !== 'message') continue;
    const msg = entry.message;
    if (!msg || msg.role !== 'toolResult') continue;
    const callId = msg.toolCallId || msg.tool_call_id;
    if (callId && toolCalls.has(callId) && msg.isError !== true) {
      successfulReads.push(...(toolCalls.get(callId) ?? []));
    }
  }

  // Build map of normalized recommended paths -> recommended skill name
  const recMap = new Map<string, string>();
  for (const r of recommended) {
    if (r.path) {
      recMap.set(normalizeSkillPath(r.path, cwd, homeDir), r.name);
    }
  }

  const readNormMap = new Map<string, string>();
  for (const raw of successfulReads) {
    const norm = normalizeSkillPath(raw, cwd, homeDir);
    if (!readNormMap.has(norm)) readNormMap.set(norm, raw);
  }

  const followed: string[] = [];
  for (const r of recommended) {
    if (r.path && readNormMap.has(normalizeSkillPath(r.path, cwd, homeDir))) {
      followed.push(r.name);
    }
  }

  const readSkills: string[] = [];
  const unrecommendedReads: string[] = [];

  for (const [norm, raw] of readNormMap.entries()) {
    if (recMap.has(norm)) {
      readSkills.push(recMap.get(norm)!);
    } else {
      const fallbackName = path.basename(path.dirname(raw)) || path.basename(raw);
      readSkills.push(fallbackName);
      unrecommendedReads.push(fallbackName);
    }
  }

  return {
    recommendedSkills: recommended.map((r) => r.name),
    readSkills,
    followed,
    unrecommendedReads,
  };
}
