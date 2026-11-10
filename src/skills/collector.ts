import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { parse as parseYaml } from 'yaml';
import { SkillSummary } from '../types.js';
import { resolveGitContext } from '../graph/git.js';
import { parseJsonc } from '../config/config-store.js';
import { resolveHermesScope } from '../memory/hermes-scope.js';

const parsedSkillCache = new Map<string, { mtimeMs: number; size: number; summary: SkillSummary | null }>();

export class SkillCollector {
  private readonly homeDir: string;

  constructor(homeDir: string = os.homedir()) {
    this.homeDir = homeDir;
  }

  /** Parse only YAML frontmatter; the markdown body is deliberately ignored. */
  private parseSkillFile(filePath: string, stat?: fs.Stats): SkillSummary | null {
    try {
      const st = stat ?? fs.statSync(filePath);
      const cached = parsedSkillCache.get(filePath);
      if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
        return cached.summary;
      }
      const content = fs.readFileSync(filePath, 'utf8');
      const match = content.match(/^(?:\uFEFF)?---\s*\r?\n([\s\S]*?)\r?\n---\s*(?:\r?\n|$)/);
      if (!match) return null;
      const frontmatter = parseYaml(match[1]) as Record<string, unknown> | null;
      if (!frontmatter || typeof frontmatter !== 'object') return null;
      if (frontmatter['disable-model-invocation'] === true) return null;

      const name = typeof frontmatter.name === 'string' && frontmatter.name.trim()
        ? frontmatter.name.trim()
        : path.basename(filePath).toLowerCase() === 'skill.md'
          ? path.basename(path.dirname(filePath))
          : path.basename(filePath, path.extname(filePath));
      const description = typeof frontmatter.description === 'string'
        ? frontmatter.description
        : '';
      if (!description) {
        parsedSkillCache.set(filePath, { mtimeMs: st.mtimeMs, size: st.size, summary: null });
        return null;
      }
      const summary: SkillSummary = { name, description, path: filePath };
      parsedSkillCache.set(filePath, { mtimeMs: st.mtimeMs, size: st.size, summary });
      return summary;
    } catch {
      return null;
    }
  }

  private readSettingsPathsFromDir(directory: string): string[] {
    const result: string[] = [];
    try {
      const settings = parseJsonc<{ skills?: unknown }>(fs.readFileSync(path.join(directory, 'settings.json'), 'utf8'));
      if (!Array.isArray(settings.skills)) return result;
      for (const item of settings.skills) {
        // Pi's canonical catalog handles exclusions/globs/packages in extension mode.
        // Standalone discovery accepts literal extra files/directories only.
        if (typeof item !== 'string' || /^[!-]/.test(item) || /[*?{}]/.test(item)) continue;
        const entry = item.replace(/^\+/, '');
        result.push(entry.startsWith('~/') ? path.join(this.homeDir, entry.slice(2)) : path.resolve(directory, entry));
      }
    } catch { /* optional settings */ }
    return result;
  }

  private collectFromPath(input: string, add: (file: string, stat: fs.Stats) => void, visitedDirs: Set<string>, visitedFiles: Set<string>, allowStandalone = true): void {
    let stat: fs.Stats;
    let real: string;
    try {
      real = fs.realpathSync(input);
      stat = fs.statSync(real);
    } catch {
      return;
    }
    if (stat.isFile()) {
      if (/\.md$/i.test(real) && !visitedFiles.has(real)) {
        visitedFiles.add(real);
        add(real, stat);
      }
      return;
    }
    if (!stat.isDirectory() || visitedDirs.has(real)) return;
    visitedDirs.add(real);
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(real, { withFileTypes: true }); } catch { return; }
    const skillFile = entries.find((entry) => entry.name === 'SKILL.md')
      ?? entries.find((entry) => entry.name.toLowerCase() === 'skill.md');
    if (skillFile) {
      this.collectFromPath(path.join(real, skillFile.name), add, visitedDirs, visitedFiles, false);
      return; // A skill's references/scripts are not additional skills.
    }
    for (const entry of entries) {
      const child = path.join(real, entry.name);
      if (entry.isDirectory() || entry.isSymbolicLink()) {
        this.collectFromPath(child, add, visitedDirs, visitedFiles, false);
      } else if (allowStandalone && entry.isFile() && /\.md$/i.test(entry.name)) {
        this.collectFromPath(child, add, visitedDirs, visitedFiles, false);
      }
    }
  }

  public collectSkills(projectRoot: string, additionalPaths: string[] = []): SkillSummary[] {
    const gitCtx = resolveGitContext(projectRoot);
    const hermes = resolveHermesScope(projectRoot, this.homeDir);
    const globalDirs = [
      path.join(this.homeDir, '.agents', 'skills'),
      path.join(hermes.agentRoot, 'skills'),
      path.join(hermes.memoryDir, 'skills'),
      ...this.readSettingsPathsFromDir(hermes.agentRoot),
    ];
    const projectDirs = [
      path.join(gitCtx.worktreeRoot, '.agents', 'skills'),
      path.join(gitCtx.worktreeRoot, '.pi', 'skills'),
      ...(gitCtx.isWorktree ? [path.join(gitCtx.mainRepoRoot, '.agents', 'skills'), path.join(gitCtx.mainRepoRoot, '.pi', 'skills')] : []),
      ...(hermes.project ? [path.join(hermes.projectsRoot, hermes.project, 'skills')] : []),
      ...this.readSettingsPathsFromDir(path.join(projectRoot, '.pi')),
      ...additionalPaths.map((p) => p.startsWith('~/') ? path.join(this.homeDir, p.slice(2)) : path.resolve(projectRoot, p)),
    ];
    // Project definitions win on name collision, while global skills emit first.
    const visitedDirs = new Set<string>();
    const visitedFiles = new Set<string>();
    const projectSkills = this.collectPathsWithState(projectDirs, visitedDirs, visitedFiles);
    const globalSkills = this.collectPathsWithState(globalDirs, visitedDirs, visitedFiles);
    const projectNames = new Set(projectSkills.map((s) => s.name));
    return [
      ...globalSkills.filter((s) => !projectNames.has(s.name)),
      ...projectSkills,
    ];
  }

  /** Learned Hermes SOPs supplement, but never override, Pi's canonical catalog. */
  public collectLearnedSkills(projectRoot: string): SkillSummary[] {
    const hermes = resolveHermesScope(projectRoot, this.homeDir);
    return this.collectPaths([
      path.join(hermes.memoryDir, 'skills'),
      ...(hermes.project ? [path.join(hermes.projectsRoot, hermes.project, 'skills')] : []),
    ]);
  }

  /**
   * Partition candidate skills so global skills always precede project-scoped skills,
   * preserving relative order within each bucket.
   */
  public orderGlobalFirst(skills: SkillSummary[], projectRoot: string): SkillSummary[] {
    const hermes = resolveHermesScope(projectRoot, this.homeDir);
    if (!hermes.project) return skills;
    const gitCtx = resolveGitContext(projectRoot);
    const isUnder = (target: string, root: string): boolean => {
      const rel = path.relative(root, target);
      return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
    };
    const projectPrefixes = [
      path.resolve(hermes.projectsRoot),
      ...[gitCtx.worktreeRoot, gitCtx.mainRepoRoot]
        .map((dir) => path.resolve(dir))
        .filter((dir) => !isUnder(path.resolve(this.homeDir), dir)),
    ];
    const globalBucket: SkillSummary[] = [];
    const projectBucket: SkillSummary[] = [];
    for (const skill of skills) {
      const resolved = skill.path
        ? (skill.path.startsWith('~/') ? path.resolve(this.homeDir, skill.path.slice(2)) : path.resolve(projectRoot, skill.path))
        : '';
      if (resolved && projectPrefixes.some((prefix) => isUnder(resolved, prefix))) {
        projectBucket.push(skill);
      } else {
        globalBucket.push(skill);
      }
    }
    return [...globalBucket, ...projectBucket];
  }

  private collectPaths(searchDirs: string[]): SkillSummary[] {
    return this.collectPathsWithState(searchDirs, new Set<string>(), new Set<string>());
  }

  private collectPathsWithState(searchDirs: string[], visitedDirs: Set<string>, visitedFiles: Set<string>): SkillSummary[] {
    const skills = new Map<string, SkillSummary>();
    const add = (file: string, stat: fs.Stats) => {
      const summary = this.parseSkillFile(file, stat);
      if (summary && !skills.has(summary.name)) skills.set(summary.name, summary);
    };
    for (const dir of searchDirs) this.collectFromPath(dir, add, visitedDirs, visitedFiles);
    return [...skills.values()];
  }

  public formatForJev(skills: SkillSummary[]): string[] {
    return skills.map((s) => `${s.name}: ${s.description}`);
  }
}
