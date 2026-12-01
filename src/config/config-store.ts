import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { isValidCustomHeaders } from './headers.js';
import { endpointFromBaseUrl, resolveConnectionEndpoint } from './endpoint.js';
export { isValidCustomHeaders } from './headers.js';
import * as jsonc from 'jsonc-parser/lib/esm/main.js';
import { JevNavigatorConfig, ExecutionMode } from '../types.js';
import { resolveGitContext } from '../graph/git.js';
import { isSystemRootOrHome } from '../graph/codegraph.js';
import { isProtectedConfigPath, writeSafeConfig } from './safe-file.js';
import { redactSensitive, sensitiveValues } from './redact.js';
import { resolveEmbeddingKey } from '../memory/vector-index.js';

export const { applyEdits, modify, parse } = jsonc;
export type ParseError = jsonc.ParseError;

export const DEFAULT_CONFIG: Required<Omit<JevNavigatorConfig, 'apiKey' | 'keyFilePath' | 'endpoint' | 'baseUrl' | 'model' | 'projects' | 'embeddingEndpoint' | 'routingBudgetMs'>> & {
  endpoint: string;
  model: string;
  embeddingEndpoint?: string;
  routingBudgetMs?: number;
  projects?: JevNavigatorConfig['projects'];
} = {
  endpoint: 'https://api.typesafe.ai/v1/systemone',
  model: 'jev-latest',
  headers: {},
  perRequestContext: 64000,
  perQuestionContext: 32000,
  contextSafetyFactor: 0.875,
  maxChoiceOptions: 255,
  enableTailInjection: true,
  enableSubsystems: true,
  enableTargetFiles: true,
  enableSkills: true,
  enableMemories: true,
  executionMode: 'auto',
  timeoutMs: 1500,
  skipLoadedSkills: true,
  skipLoadedMemories: true,
  maxMemoryGuards: 80, // legacy configuration only; never a routing candidate cutoff
  maxInjectedMemoryGuards: 3,
  maxInjectedSkills: 3,
  skillApplicabilityThreshold: 0.75,
  memoryApplicabilityThreshold: 0.75,
  memoryCandidateLimit: 64,
  memoryCandidateTokens: 8000,
  enableVectorRecall: true,
  embeddingKeyFile: '~/.pi/agent/secrets/embedding.key',
  embeddingModel: 'unsloth/embeddinggemma-2-GGUF',
  embeddingDims: 768,
  embeddingTimeoutMs: 300,
  vectorCandidateLimit: 40,
  cacheTtlDays: 7,
  logDecisions: true,
  ignoreDirs: [
    '.git', '.worktrees', 'node_modules', 'vendor', 'dist', 'build', 'test-output', 'tmp', 'temp',
    '.agents', '.pi', '.gitnexus', '.llm-wiki', 'auths', 'logs', 'subagent-artifacts',
    'Library', 'Applications', '.cache', '.cargo', '.rustup', '.npm', '.bun', '.pnpm', '.yarn',
    '.local', '.vscode', '.idea', 'Downloads', 'Movies', 'Music', 'Pictures', 'VirtualBox VMs',
    '.cocoapods', '.gradle', '.m2', '.docker', '.orbstack', '.colima', '.venv', 'venv', 'env',
    'target', 'out', '.next', '.nuxt', 'coverage', '.terraform',
  ],
  maxFilesIndexed: 3000,
  maxScanDepth: 8,
};

const PROTECTED_PROJECT_KEYS = new Set<keyof JevNavigatorConfig>(['headers', 'endpoint', 'baseUrl', 'apiKey', 'keyFilePath', 'embeddingEndpoint', 'embeddingKeyFile']);
const DEPRECATED_KEYWORD_KEYS = new Set(['enableKeywordExpansion', 'keywordModel', 'keywordTimeoutMs']);
const DEPRECATED_KEYWORD_DIAGNOSTIC = '⚠️ Gemini keyword expansion was removed; enableKeywordExpansion/keywordModel/keywordTimeoutMs are ignored.';
const CONFIG_KEYS = new Set<keyof JevNavigatorConfig>([
  'headers', 'perRequestContext', 'perQuestionContext', 'contextSafetyFactor', 'maxChoiceOptions',
  'apiKey', 'keyFilePath', 'endpoint', 'baseUrl', 'model', 'enableTailInjection', 'enableSubsystems', 'enableTargetFiles',
  'enableSkills', 'enableMemories', 'executionMode', 'timeoutMs', 'routingBudgetMs', 'skipLoadedSkills', 'skipLoadedMemories',
  'maxMemoryGuards', 'maxInjectedMemoryGuards', 'maxInjectedSkills', 'skillApplicabilityThreshold', 'memoryApplicabilityThreshold', 'memoryCandidateLimit', 'memoryCandidateTokens',
  'enableVectorRecall', 'embeddingEndpoint', 'embeddingKeyFile', 'embeddingModel', 'embeddingDims', 'embeddingTimeoutMs', 'vectorCandidateLimit',
  'cacheTtlDays', 'logDecisions', 'ignoreDirs', 'maxFilesIndexed', 'maxScanDepth',
  'projects',
]);
type ConfigKey = keyof JevNavigatorConfig;
type Layer = Partial<JevNavigatorConfig>;

/** Kept for compatibility; parsing itself is delegated to jsonc-parser. */
export function stripJsoncComments(text: string): string {
  const errors: ParseError[] = [];
  const value = parse(text, errors, { allowTrailingComma: true });
  return errors.length ? text : JSON.stringify(value);
}

export function parseJsonc<T>(raw: string): T {
  const errors: ParseError[] = [];
  const value = parse(raw, errors, { allowTrailingComma: true });
  if (errors.length) throw new Error(`JSONC parse error at offset ${errors[0].offset}`);
  return value as T;
}

function validateLayer(value: unknown, label: string, diagnostics: string[]): Layer {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    diagnostics.push(`⚠️ Invalid ${label} config: expected an object.`);
    return {};
  }
  const result: Layer = {};
  let deprecatedKeywordKeySeen = false;
  for (const [rawKey, rawValue] of Object.entries(value)) {
    if (DEPRECATED_KEYWORD_KEYS.has(rawKey)) { deprecatedKeywordKeySeen = true; continue; }
    if (!CONFIG_KEYS.has(rawKey as ConfigKey)) {
      diagnostics.push(`⚠️ Ignoring unknown ${label} config key: ${rawKey}.`);
      continue;
    }
    const key = rawKey as ConfigKey;
    let validBaseUrl = false;
    if (key === 'baseUrl' && typeof rawValue === 'string') {
      try { endpointFromBaseUrl(rawValue); validBaseUrl = true; } catch { /* no untrusted URL in diagnostics */ }
    }
    const valid = key === 'baseUrl' ? validBaseUrl : key === 'headers'
      ? isValidCustomHeaders(rawValue)
      : key === 'projects'
      ? (typeof rawValue === 'object' && rawValue !== null)
      : key === 'executionMode'
      ? rawValue === 'auto' || rawValue === 'parallel' || rawValue === 'unified'
      : key === 'apiKey' || key === 'keyFilePath' || key === 'endpoint' || key === 'model'
          || key === 'embeddingEndpoint' || key === 'embeddingKeyFile' || key === 'embeddingModel'
        ? typeof rawValue === 'string' && rawValue.length > 0
        : ['enableTailInjection', 'enableSubsystems', 'enableTargetFiles', 'enableSkills', 'enableMemories', 'logDecisions', 'enableVectorRecall', 'skipLoadedSkills', 'skipLoadedMemories'].includes(key)
          ? typeof rawValue === 'boolean'
          : key === 'ignoreDirs'
            ? Array.isArray(rawValue) && rawValue.every((item) => typeof item === 'string')
            : typeof rawValue === 'number' && Number.isFinite(rawValue) &&
              (key === 'contextSafetyFactor' ? rawValue > 0 && rawValue <= 1
                : key === 'skillApplicabilityThreshold' || key === 'memoryApplicabilityThreshold'
                ? rawValue > 0.5 && rawValue <= 1
                : (key === 'timeoutMs' || key === 'embeddingTimeoutMs' || key === 'embeddingDims' || key === 'routingBudgetMs' || key === 'perRequestContext' || key === 'perQuestionContext' || key === 'maxChoiceOptions') ? Number.isSafeInteger(rawValue) && rawValue > 0
                : ['maxMemoryGuards', 'maxInjectedMemoryGuards', 'maxInjectedSkills', 'memoryCandidateLimit', 'memoryCandidateTokens', 'vectorCandidateLimit'].includes(key) ? Number.isSafeInteger(rawValue) && rawValue >= 0
                  : rawValue >= 0);
    if (!valid) {
      diagnostics.push(`⚠️ Ignoring invalid ${label} config value for ${key}.`);
      continue;
    }
    if (key === 'maxMemoryGuards') {
      diagnostics.push('⚠️ maxMemoryGuards no longer limits routing candidates; use memoryCandidateLimit/memoryCandidateTokens for retrieval, maxInjectedMemoryGuards for tail output and enableMemories to disable routing.');
    }
    const clamped = key === 'embeddingTimeoutMs' ? Math.min(rawValue as number, 3000)
      : key === 'routingBudgetMs' ? Math.min(rawValue as number, 15000)
      : key === 'vectorCandidateLimit' ? Math.min(rawValue as number, 128)
      : rawValue;
    result[key] = (key === 'headers' ? { ...(clamped as Record<string, string>) } : clamped) as never;
  }
  if (deprecatedKeywordKeySeen) diagnostics.push(DEPRECATED_KEYWORD_DIAGNOSTIC);
  return result;
}

function parseFile(filePath: string, label: string, diagnostics: string[], secrets: Set<string>): Layer | null {
  try {
    const errors: ParseError[] = [];
    const value = parse(fs.readFileSync(filePath, 'utf8'), errors, { allowTrailingComma: true });
    for (const secret of sensitiveValues(value)) secrets.add(secret);
    if (errors.length) throw new Error(`JSONC parse error at offset ${errors[0].offset}`);
    return validateLayer(value, label, diagnostics);
  } catch (err) {
    diagnostics.push(`⚠️ Failed to parse ${label} config [${filePath}]: ${err instanceof Error ? err.message : String(err)}.`);
    return null;
  }
}

export class JevConfigStore {
  private config: JevNavigatorConfig;
  private projectRoot: string;
  private homeDir: string;
  private diagnostics: string[] = [];
  private diagnosticSecrets = new Set<string>();
  private globalLayer: Layer = {};
  private projectLayer: Layer = {};
  private globalConfigPath: string | null = null;
  private projectConfigPath: string | null = null;
  private explicitKeys = new Set<ConfigKey>();

  constructor(projectRoot: string = process.cwd(), overrides: JevNavigatorConfig = {}, homeDir: string = os.homedir()) {
    this.projectRoot = projectRoot;
    this.homeDir = homeDir;
    this.config = this.loadConfig(overrides);
  }

  public getDiagnostics(): string[] {
    return redactSensitive(this.diagnostics, [
      ...this.diagnosticSecrets, ...sensitiveValues(this.config), process.env.TYPESAFE_API_KEY ?? '', process.env.JEV_API_KEY ?? '',
      resolveEmbeddingKey(this.config, this.homeDir) ?? '',
    ]) as string[];
  }

  private candidatePaths(base: string): string[] { return [`${base}.jsonc`, `${base}.json`]; }

  private protectedGlobalPaths(): string[] {
    const home = this.homeDir;
    const keyFiles = [this.globalLayer.keyFilePath, this.config?.keyFilePath]
      .filter((file): file is string => !!file)
      .map((file) => file.startsWith('~/') ? path.join(home, file.slice(2)) : path.resolve(file));
    return [
      ...this.candidatePaths(path.join(home, '.pi', 'agent', 'jev-config')),
      ...this.candidatePaths(path.join(home, '.pi', 'jev-config')),
      path.join(home, '.pi', 'agent', 'secrets', 'jev.key'), path.join(home, '.pi', 'secrets', 'jev.key'),
      ...keyFiles,
    ];
  }

  private loadLayer(bases: string | string[], label: string): { layer: Layer; filePath: string | null } {
    const list = Array.isArray(bases) ? bases : [bases];
    for (const base of list) {
      for (const candidate of this.candidatePaths(base)) {
        if (!fs.existsSync(candidate)) continue;
        if (label === 'project' && isProtectedConfigPath(candidate, this.protectedGlobalPaths())) {
          this.diagnostics.push('⚠️ Ignoring protected global file as a project config.');
          continue;
        }
        const parsed = parseFile(candidate, label, this.diagnostics, this.diagnosticSecrets);
        if (parsed) return { layer: parsed, filePath: candidate };
      }
    }
    return { layer: {}, filePath: null };
  }

  private loadConfig(overrides: JevNavigatorConfig): JevNavigatorConfig {
    this.diagnostics = [];
    const globalBases = [
      path.join(this.homeDir, '.pi', 'agent', 'jev-config'),
      path.join(this.homeDir, '.pi', 'jev-config'),
    ];
    const projectBases = [
      path.join(this.projectRoot, '.pi', 'jev-config'),
      path.join(this.projectRoot, '.jev-config'),
      path.join(this.projectRoot, 'jev-config'),
    ];
    const global = this.loadLayer(globalBases, 'global');
    this.globalLayer = global.layer;
    const project = this.loadLayer(projectBases, 'project');
    this.projectLayer = Object.fromEntries(
      Object.entries(project.layer).filter(([key]) => !PROTECTED_PROJECT_KEYS.has(key as ConfigKey)),
    );
    this.globalConfigPath = global.filePath;
    this.projectConfigPath = project.filePath;
    for (const key of Object.keys(project.layer) as ConfigKey[]) {
      if (PROTECTED_PROJECT_KEYS.has(key)) this.diagnostics.push(`⚠️ Ignoring protected project config key: ${key}.`);
    }
    const matchedProjectRule = this.resolveGlobalProjectRule(global.layer.projects);
    for (const secret of sensitiveValues(overrides)) this.diagnosticSecrets.add(secret);
    const trustedOverrides = validateLayer(overrides, 'constructor', this.diagnostics);
    return {
      ...DEFAULT_CONFIG,
      headers: {},
      ...this.globalLayer,
      ...matchedProjectRule,
      ...this.projectLayer,
      ...trustedOverrides,
      endpoint: resolveConnectionEndpoint(trustedOverrides.endpoint || trustedOverrides.baseUrl ? trustedOverrides : this.globalLayer),
    };
  }

  private normalizePathCandidate(targetPath: string): string {
    const raw = targetPath.trim();
    const resolved = raw === '~' || raw.startsWith('~/') || raw.startsWith('~\\')
      ? path.resolve(this.homeDir, raw.replace(/^~[/\\]?/, ''))
      : path.resolve(raw);
    try {
      return fs.realpathSync(resolved);
    } catch {
      return resolved;
    }
  }

  private resolveGlobalProjectRule(projectsConfig: unknown): Layer {
    if (!projectsConfig || typeof projectsConfig !== 'object') return {};
    const gitCtx = resolveGitContext(this.projectRoot);
    const realOrResolve = (p: string) => {
      try { return fs.realpathSync(path.resolve(p)); } catch { return path.resolve(p); }
    };
    const resolvedProject = realOrResolve(this.projectRoot);
    const resolvedMain = realOrResolve(gitCtx.mainRepoRoot);
    const resolvedWorktree = realOrResolve(gitCtx.worktreeRoot);

    const entries: Array<{ path: string; config: unknown }> = [];
    if (Array.isArray(projectsConfig)) {
      for (const item of projectsConfig) {
        if (item && typeof item === 'object' && typeof (item as any).path === 'string') {
          const { path: p, ...rest } = item as any;
          entries.push({ path: p, config: rest });
        }
      }
    } else {
      for (const [p, cfg] of Object.entries(projectsConfig)) {
        entries.push({ path: p, config: cfg });
      }
    }

    const resolvedEntries = entries.map((entry) => ({
      ...entry,
      normalized: this.normalizePathCandidate(entry.path),
    }));

    for (const entry of resolvedEntries) {
      if (
        entry.normalized === resolvedProject ||
        entry.normalized === resolvedMain ||
        entry.normalized === resolvedWorktree
      ) {
        const validated = validateLayer(entry.config, `projects[${entry.path}]`, this.diagnostics);
        return Object.fromEntries(
          Object.entries(validated).filter(([k]) => !PROTECTED_PROJECT_KEYS.has(k as ConfigKey))
        );
      }
    }

    // Subdirectory inheritance for non-git document/project trees (e.g. docs-root/2026/weekly):
    // never inherit from ~/system roots, across a .git repo boundary, or from multi-repo workspace containers.
    const isMultiRepoContainer = (dirPath: string): boolean => {
      try {
        let childRepos = 0;
        for (const dirent of fs.readdirSync(dirPath, { withFileTypes: true })) {
          if (!dirent.isDirectory() || dirent.name.startsWith('.')) continue;
          if (fs.existsSync(path.join(dirPath, dirent.name, '.git'))) {
            if (++childRepos >= 2) return true;
          }
        }
      } catch { /* unreadable dir */ }
      return false;
    };

    const crossesGitBoundary = (ancestor: string, target: string): boolean => {
      let cur = target;
      while (cur && cur !== ancestor) {
        if (fs.existsSync(path.join(cur, '.git'))) return true;
        const parent = path.dirname(cur);
        if (parent === cur) break;
        cur = parent;
      }
      return false;
    };

    let bestSubdirMatch: (typeof resolvedEntries)[number] | undefined;
    for (const entry of resolvedEntries) {
      if (isSystemRootOrHome(entry.normalized, this.homeDir)) continue;
      const rel = path.relative(entry.normalized, resolvedProject);
      if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) continue;
      if (crossesGitBoundary(entry.normalized, resolvedProject)) continue;
      if (isMultiRepoContainer(entry.normalized)) continue;
      if (!bestSubdirMatch || entry.normalized.length > bestSubdirMatch.normalized.length) {
        bestSubdirMatch = entry;
      }
    }
    if (bestSubdirMatch) {
      const validated = validateLayer(bestSubdirMatch.config, `projects[${bestSubdirMatch.path}]`, this.diagnostics);
      return Object.fromEntries(
        Object.entries(validated).filter(([k]) => !PROTECTED_PROJECT_KEYS.has(k as ConfigKey))
      );
    }
    return {};
  }

  public get(): JevNavigatorConfig { return { ...this.config, headers: { ...this.config.headers } }; }

  public set(updates: Partial<JevNavigatorConfig>): void {
    for (const secret of sensitiveValues(updates)) this.diagnosticSecrets.add(secret);
    const valid = validateLayer(updates, 'runtime', this.diagnostics);
    this.config = { ...this.config, ...valid,
      ...(valid.endpoint || valid.baseUrl ? { endpoint: resolveConnectionEndpoint(valid) } : {}),
    };
    for (const key of Object.keys(valid) as ConfigKey[]) this.explicitKeys.add(key);
  }

  public toggle(feature: 'subsystems' | 'files' | 'skills' | 'memories' | 'mode'): { key: string; newValue: boolean | string } {
    const mapping = {
      subsystems: 'enableSubsystems', files: 'enableTargetFiles', skills: 'enableSkills', memories: 'enableMemories',
    } as const;
    if (feature === 'mode') {
      const modes: ExecutionMode[] = ['auto', 'parallel', 'unified'];
      const nextMode = modes[(modes.indexOf(this.config.executionMode || 'auto') + 1) % modes.length];
      this.set({ executionMode: nextMode });
      return { key: 'executionMode', newValue: nextMode };
    }
    const key = mapping[feature];
    const value = !this.config[key];
    this.set({ [key]: value });
    return { key, newValue: value };
  }

  private writeConfig(baseDir: string, baseName: string, values: Layer, existingPath: string | null, removeProtected: boolean): string {
    const configPath = existingPath || path.join(baseDir, `${baseName}.json`);
    writeSafeConfig(configPath, removeProtected ? this.projectRoot : this.homeDir,
      removeProtected ? this.protectedGlobalPaths() : [], (existing) => {
        if (!existingPath || existing === null) return JSON.stringify(values, null, 2) + '\n';
        let output = existing;
        const formattingOptions = { formattingOptions: { insertSpaces: true, tabSize: 2 } };
        if (removeProtected) {
          for (const key of PROTECTED_PROJECT_KEYS) output = applyEdits(output, modify(output, [key], undefined, formattingOptions));
        }
        for (const [key, value] of Object.entries(values)) {
          output = applyEdits(output, modify(output, [key], value, formattingOptions));
        }
        return output.endsWith('\n') ? output : output + '\n';
      });
    return configPath;
  }

  public saveProjectConfig(): string {
    const values: Layer = { ...this.projectLayer };
    for (const key of this.explicitKeys) {
      if (!PROTECTED_PROJECT_KEYS.has(key)) (values as Record<string, unknown>)[key] = this.config[key];
    }
    const targetDir = this.projectConfigPath ? path.dirname(this.projectConfigPath)
      : this.normalizePathCandidate(this.projectRoot) === this.normalizePathCandidate(this.homeDir) ? this.projectRoot : path.join(this.projectRoot, '.pi');
    const isHome = this.normalizePathCandidate(this.projectRoot) === this.normalizePathCandidate(this.homeDir);
    const baseName = this.projectConfigPath ? path.basename(this.projectConfigPath).replace(/\.(?:jsonc|json)$/, '') : isHome ? '.jev-config' : 'jev-config';
    const result = this.writeConfig(targetDir, baseName, values, this.projectConfigPath, true);
    this.projectConfigPath = result;
    return result;
  }

  public saveGlobalConfig(): string {
    const values: Layer = { ...this.globalLayer };
    for (const key of this.explicitKeys) (values as Record<string, unknown>)[key] = this.config[key];
    // Switching to a base URL must not leave an old exact endpoint shadowing it after reload.
    if (this.explicitKeys.has('baseUrl') && !this.explicitKeys.has('endpoint')) values.endpoint = undefined;
    const result = this.writeConfig(path.join(this.homeDir, '.pi', 'agent'), 'jev-config', values, this.globalConfigPath, false);
    this.globalConfigPath = result;
    return result;
  }
}
