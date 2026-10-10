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

function extractReadPath(argumentsPayload: unknown): string | undefined {
  if (!argumentsPayload) return undefined;
  if (typeof argumentsPayload === 'object' && argumentsPayload !== null) {
    const p = (argumentsPayload as { path?: unknown }).path;
    return typeof p === 'string' ? p : undefined;
  }
  if (typeof argumentsPayload === 'string') {
    try {
      const parsed = JSON.parse(argumentsPayload);
      if (typeof parsed?.path === 'string') return parsed.path;
    } catch {
      return undefined;
    }
  }
  return undefined;
}

/**
 * Derive from the session branch the set of SKILL.md files successfully read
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
  const toolCalls = new Map<string, string>(); // toolCallId -> normalizedPath

  for (const entry of active) {
    if (entry?.type !== 'message') continue;
    const msg = entry.message;
    if (!msg || msg.role !== 'assistant' || !Array.isArray(msg.content)) continue;
    for (const part of msg.content) {
      if (part && typeof part === 'object' && part.type === 'toolCall' && part.name === 'read') {
        const rawPath = extractReadPath(part.arguments);
        if (typeof rawPath === 'string' && rawPath.trim().endsWith('SKILL.md')) {
          toolCalls.set(part.id, normalizeSkillPath(rawPath, cwd, homeDir));
        }
      }
    }
  }

  const loaded = new Set<string>();
  for (const entry of active) {
    if (entry?.type !== 'message') continue;
    const msg = entry.message;
    if (!msg || msg.role !== 'toolResult') continue;
    const callId = msg.toolCallId || msg.tool_call_id;
    if (callId && toolCalls.has(callId) && msg.isError !== true) {
      const normalized = toolCalls.get(callId);
      if (normalized) loaded.add(normalized);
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

  const toolCalls = new Map<string, string>(); // toolCallId -> rawPath
  for (const entry of runEntries) {
    if (entry?.type !== 'message') continue;
    const msg = entry.message;
    if (!msg || msg.role !== 'assistant' || !Array.isArray(msg.content)) continue;
    for (const part of msg.content) {
      if (part && typeof part === 'object' && part.type === 'toolCall' && part.name === 'read') {
        const rawPath = extractReadPath(part.arguments);
        if (typeof rawPath === 'string' && rawPath.trim().endsWith('SKILL.md')) {
          toolCalls.set(part.id, rawPath);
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
      successfulReads.push(toolCalls.get(callId)!);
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
