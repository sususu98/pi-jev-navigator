import { execSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, test } from 'bun:test';
import { CodeGraphExtractor } from '../src/graph/codegraph.js';
import { resolveGitContext } from '../src/graph/git.js';

const extractor = new CodeGraphExtractor();

describe('graph regressions', () => {
  test('resets global regex state between symbol extractions', () => {
    expect(extractor.extractSymbols('a.ts', 'export const First = 1; export const Extra = 2;', 1)).toEqual(['First']);
    expect(extractor.extractSymbols('b.ts', 'export const Second = 2;')).toEqual(['Second']);
  });

  test('resolves repository and linked worktree metadata from subdirectories', () => {
    const root = mkdtempSync(join(tmpdir(), 'jev-git-'));
    const worktree = `${root}-worktree`;
    try {
      execSync('git init -q && git config user.email test@example.com && git config user.name test && touch root.go && git add root.go && git commit -qm init', { cwd: root });
      mkdirSync(join(root, 'sub'));
      const repo = resolveGitContext(join(root, 'sub'));
      expect(repo.mainRepoRoot).toBe(realpathSync(root));
      execSync(`git worktree add -q -b regression ${worktree}`, { cwd: root });
      const linked = resolveGitContext(join(worktree, ''));
      expect(linked.isWorktree).toBe(true);
      expect(linked.mainRepoRoot).toBe(realpathSync(root));
    } finally {
      rmSync(worktree, { recursive: true, force: true });
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('recognizes TSX and JSX files and tests', () => {
    expect(extractor.isTestFile('src/view.test.tsx')).toBe(true);
    expect(extractor.isTestFile('src/view.spec.jsx')).toBe(true);
    expect(extractor.isTestFile('src/view.tsx')).toBe(false);

    const root = mkdtempSync(join(tmpdir(), 'jev-graph-'));
    mkdirSync(join(root, 'src'));
    writeFileSync(join(root, 'src', 'view.tsx'), 'export function View() {}');
    const graph = extractor.generateTrieDSL({ rootDir: root, excludeTests: true });
    expect(graph.dsl).toContain('view.tsx->View');
  });

  test('extracts single-letter exported Go functions and types such as F and T', () => {
    const goCode = `
package main

type T struct {
\tField int
}

type S struct {
\tField string
}

func F() {}
func G(a int) bool { return true }
func (t *T) M() {}
`;
    const symbols = extractor.extractSymbols('main.go', goCode);
    expect(symbols).toContain('T');
    expect(symbols).toContain('S');
    expect(symbols).toContain('F');
    expect(symbols).toContain('G');
    expect(symbols).toContain('M');
  });

  test('skips nested git repositories while indexing normal subdirectories', () => {
    const root = mkdtempSync(join(tmpdir(), 'jev-nested-git-'));
    try {
      mkdirSync(join(root, '.git'));
      mkdirSync(join(root, 'src'));
      writeFileSync(join(root, 'src', 'app.ts'), 'export function MainApp() {}');
      // Nested clone with .git directory
      mkdirSync(join(root, 'embedded-repo', '.git'), { recursive: true });
      writeFileSync(join(root, 'embedded-repo', 'leak.go'), 'package main\nfunc LeakedFunc() {}');
      // Nested worktree/submodule with .git file
      mkdirSync(join(root, 'sub-worktree'), { recursive: true });
      writeFileSync(join(root, 'sub-worktree', '.git'), 'gitdir: ../somewhere');
      writeFileSync(join(root, 'sub-worktree', 'sub.ts'), 'export function SubLeak() {}');

      const graph = extractor.generateTrieDSL({ rootDir: root, excludeTests: true });
      expect(graph.dsl).toContain('app.ts->MainApp');
      expect(graph.dsl).not.toContain('LeakedFunc');
      expect(graph.dsl).not.toContain('SubLeak');
      expect(graph.totalFiles).toBe(1);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('skips .venv-* virtualenvs, pyvenv.cfg directories, testdata, generated dirs, and .d.ts/.pb.go artifacts', () => {
    const root = mkdtempSync(join(tmpdir(), 'jev-venv-'));
    try {
      mkdirSync(join(root, 'src'));
      writeFileSync(join(root, 'src', 'real.ts'), 'export function RealHandler() {}');
      writeFileSync(join(root, 'src', 'types.d.ts'), 'export interface AmbientOnly {}');
      writeFileSync(join(root, 'src', 'model.pb.go'), 'package src\nfunc ProtoArtifact() {}');

      mkdirSync(join(root, '.venv-xmir', 'lib', 'site-packages', 'pip'), { recursive: true });
      writeFileSync(join(root, '.venv-xmir', 'lib', 'site-packages', 'pip', 'rich.py'), 'def PipVendorLeak(): pass');

      mkdirSync(join(root, 'my_py_env'), { recursive: true });
      writeFileSync(join(root, 'my_py_env', 'pyvenv.cfg'), 'home = /usr/local/bin\n');
      writeFileSync(join(root, 'my_py_env', 'helper.py'), 'def PyvenvMarkerLeak(): pass');

      mkdirSync(join(root, 'internal', 'testdata'), { recursive: true });
      writeFileSync(join(root, 'internal', 'testdata', 'sample.go'), 'package testdata\nfunc GoTestdataLeak() {}');

      mkdirSync(join(root, 'src', 'generated', 'prisma'), { recursive: true });
      writeFileSync(join(root, 'src', 'generated', 'prisma', 'client.ts'), 'export class PrismaGeneratedLeak {}');

      const graph = extractor.generateTrieDSL({ rootDir: root, excludeTests: true });
      expect(graph.dsl).toContain('real.ts->RealHandler');
      for (const leak of ['AmbientOnly', 'ProtoArtifact', 'PipVendorLeak', 'PyvenvMarkerLeak', 'GoTestdataLeak', 'PrismaGeneratedLeak']) {
        expect(graph.dsl).not.toContain(leak);
      }
      expect(graph.totalFiles).toBe(1);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
