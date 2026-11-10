import { execSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';

export interface GitContext {
  worktreeRoot: string;
  mainRepoRoot: string;
  projectName: string;
  isWorktree: boolean;
  branch?: string;
}

function readGitBranch(gitDir: string): string | undefined {
  try {
    const head = fs.readFileSync(path.join(gitDir, 'HEAD'), 'utf8').trim();
    if (head.startsWith('ref: refs/heads/')) return head.slice('ref: refs/heads/'.length).trim() || undefined;
  } catch { /* ignore */ }
  return undefined;
}

/**
 * Fast filesystem-first resolution of Git repository and worktree context without spawning git processes.
 */
function resolveGitContextFromFs(targetPath: string): GitContext | null {
  let current = path.resolve(targetPath);
  for (;;) {
    const dotGit = path.join(current, '.git');
    try {
      const stat = fs.statSync(dotGit);
      if (stat.isDirectory()) {
        const worktreeRoot = fs.realpathSync(current);
        const gitCommonDir = fs.realpathSync(dotGit);
        const mainRepoRoot = path.basename(gitCommonDir) === '.git' ? path.dirname(gitCommonDir) : worktreeRoot;
        return {
          worktreeRoot,
          mainRepoRoot,
          projectName: path.basename(mainRepoRoot),
          isWorktree: path.resolve(worktreeRoot) !== path.resolve(mainRepoRoot),
          branch: readGitBranch(dotGit),
        };
      }
      if (stat.isFile()) {
        const content = fs.readFileSync(dotGit, 'utf8');
        const match = /^gitdir:\s*(.+)$/m.exec(content);
        if (match) {
          const worktreeRoot = fs.realpathSync(current);
          const gitDirRaw = match[1].trim();
          const gitDir = fs.realpathSync(path.isAbsolute(gitDirRaw) ? gitDirRaw : path.resolve(current, gitDirRaw));
          let commonDir = gitDir;
          try {
            const commondirRel = fs.readFileSync(path.join(gitDir, 'commondir'), 'utf8').trim();
            if (commondirRel) {
              commonDir = fs.realpathSync(path.isAbsolute(commondirRel) ? commondirRel : path.resolve(gitDir, commondirRel));
            }
          } catch {
            const parent = path.dirname(gitDir);
            if (path.basename(parent) === 'worktrees') commonDir = path.dirname(parent);
          }
          const mainRepoRoot = path.basename(commonDir) === '.git' ? path.dirname(commonDir) : worktreeRoot;
          return {
            worktreeRoot,
            mainRepoRoot,
            projectName: path.basename(mainRepoRoot),
            isWorktree: path.resolve(worktreeRoot) !== path.resolve(mainRepoRoot),
            branch: readGitBranch(gitDir),
          };
        }
      }
    } catch { /* continue walking up */ }
    const parent = path.dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

/**
 * Resolve Git repository context including Worktrees and canonical project root
 */
export function resolveGitContext(targetPath: string = process.cwd()): GitContext {
  const fast = resolveGitContextFromFs(targetPath);
  if (fast) return fast;
  try {
    const worktreeRoot = execSync('git rev-parse --show-toplevel', {
      cwd: targetPath,
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();

    const gitCommonDirRaw = execSync('git rev-parse --git-common-dir', {
      cwd: targetPath,
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();

    // git prints relative paths relative to the command's cwd, not the
    // worktree root (important when targetPath is a subdirectory).
    const gitCommonDirPath = path.isAbsolute(gitCommonDirRaw)
      ? gitCommonDirRaw
      : path.resolve(targetPath, gitCommonDirRaw);
    const gitCommonDir = fs.realpathSync(gitCommonDirPath);

    // Only the standard .git layout identifies a main working root. A separate
    // metadata directory is not another project to scan or load skills from.
    const mainRepoRoot = path.basename(gitCommonDir) === '.git' ? path.dirname(gitCommonDir) : worktreeRoot;
    const projectName = path.basename(mainRepoRoot);
    const isWorktree = path.resolve(worktreeRoot) !== path.resolve(mainRepoRoot);

    let branch: string | undefined;
    try {
      branch = execSync('git branch --show-current', {
        cwd: targetPath,
        encoding: 'utf-8',
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim();
    } catch {
      // Ignore
    }

    return {
      worktreeRoot,
      mainRepoRoot,
      projectName,
      isWorktree,
      branch: branch || undefined,
    };
  } catch {
    const resolved = path.resolve(targetPath);
    return {
      worktreeRoot: resolved,
      mainRepoRoot: resolved,
      projectName: path.basename(resolved),
      isWorktree: false,
    };
  }
}
