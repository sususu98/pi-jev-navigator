import { expect, it } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { makeHermesDatabase } from './memory-support.ts';

it('loads vector dependencies through a bundled extension symlink alongside Pi highlighting', async () => {
  const repo = fileURLToPath(new URL('..', import.meta.url));
  // Keep the real bundle beside installed dependencies, but the link and runner
  // outside the repo with no node_modules in their ancestry, like Pi extensions.
  const output = fs.mkdtempSync(path.join(repo, '.jev-deps-test-'));
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'jev-link-'));
  try {
    const bundle = path.join(output, 'index.js');
    const built = await Bun.build({
      entrypoints: [path.join(repo, 'src/index.ts')],
      outdir: output, target: 'node', format: 'esm',
      external: ['@earendil-works/pi-coding-agent', '@lancedb/lancedb', 'apache-arrow'],
    });
    expect(built.success).toBe(true);
    const link = path.join(base, 'jev-navigator.mjs');
    fs.symlinkSync(bundle, link);
    const highlighter = pathToFileURL(path.join(repo,
      'node_modules/@earendil-works/pi-coding-agent/dist/utils/syntax-highlight.js')).href;
    const runner = path.join(base, 'run.mjs');
    fs.writeFileSync(runner, `
      import assert from 'node:assert/strict';
      import { HermesVectorIndex } from ${JSON.stringify(pathToFileURL(link).href)};
      const home = process.argv[2];
      const transport = async (_url, init) => {
        const body = JSON.parse(init.body);
        return Response.json({ model: body.model, data: body.input.map((_, index) => ({
          index, embedding: Array.from({ length: 768 }, (_, i) => i === 0 ? 1 : 0),
        })) });
      };
      const index = new HermesVectorIndex(home, transport);
      const config = { embeddingEndpoint: 'http://embed.invalid/v1/embeddings', embeddingTimeoutMs: 1000 };
      const [sync, highlighting] = await Promise.all([
        index.sync(home, config),
        import(${JSON.stringify(highlighter)}).then(async module => {
          await module.loadAllHighlightLanguages();
          return module.highlight('const value = 1;', { language: 'javascript' });
        }),
      ]);
      assert.equal(sync.status, 'ready');
      assert.equal(sync.added, 1);
      assert.ok(highlighting.length > 0);
      const result = await index.search('capsule rule', home, config);
      assert.equal(result.status, 'ready');
      assert.deepEqual(result.ids, ['hermes_1']);
      console.log('symlink vector sync/search and highlighting ready');
    `);
    for (const [i, [runtime, args]] of [
      ['bun', []], ['bun', ['--no-install']], ['node', ['--preserve-symlinks']],
    ].entries()) {
      const home = path.join(base, `home-${i}`);
      makeHermesDatabase(home, [{ content: 'Capsule rule', project: null }]);
      const key = path.join(home, '.pi/agent/secrets/embedding.key');
      fs.mkdirSync(path.dirname(key), { recursive: true });
      fs.writeFileSync(key, 'TEST_EMBED_KEY');
      const stdout = execFileSync(runtime as string, [...args, runner, home], {
        cwd: base, encoding: 'utf8', timeout: 15_000,
      });
      expect(stdout).toContain('symlink vector sync/search and highlighting ready');
    }
  } finally {
    fs.rmSync(output, { recursive: true, force: true });
    fs.rmSync(base, { recursive: true, force: true });
  }
}, 60_000);
