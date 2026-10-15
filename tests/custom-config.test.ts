import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DEFAULT_CONFIG, isValidCustomHeaders, JevConfigStore } from '../src/config/config-store.js';
import { redactSensitive, sensitiveValues } from '../src/config/redact.js';
import type { JevNavigatorConfig } from '../src/types.js';

let base: string, home: string, root: string, globalFile: string, projectFile: string;
const put = (file: string, value: unknown) => {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(value));
};
beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'jev-custom-config-'));
  home = join(base, 'home'); root = join(base, 'project');
  mkdirSync(home); mkdirSync(root);
  globalFile = join(home, '.pi/agent/jev-config.json');
  projectFile = join(root, '.pi/jev-config.json');
});
afterEach(() => rmSync(base, { recursive: true, force: true }));
const store = (overrides: JevNavigatorConfig = {}) => new JevConfigStore(root, overrides, home);

describe('custom routing configuration', () => {
  it('provides defaults and retains configurable model', () => {
    expect(store().get()).toMatchObject({ headers: {}, perRequestContext: 64000,
      perQuestionContext: 32000, contextSafetyFactor: 0.875, model: 'jev-latest' });
    expect(store({ model: 'custom-model' }).get().model).toBe('custom-model');
  });

  it('validates positive safe integer context limits on file, constructor and runtime paths', () => {
    for (const key of ['perRequestContext', 'perQuestionContext'] as const) {
      for (const invalid of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, NaN, Infinity, '64000', null]) {
        put(globalFile, { [key]: invalid });
        expect(store().get()[key]).toBe(DEFAULT_CONFIG[key]);
        const instance = store({ [key]: invalid } as any);
        instance.set({ [key]: invalid } as any);
        expect(instance.get()[key]).toBe(DEFAULT_CONFIG[key]);
        expect(instance.getDiagnostics().join(' ')).toContain(`value for ${key}`);
      }
      for (const valid of [1, 128000, Number.MAX_SAFE_INTEGER]) {
        put(globalFile, { [key]: valid });
        expect(store().get()[key]).toBe(valid);
      }
    }
  });

  it('validates finite safety factors in (0, 1]', () => {
    for (const invalid of [0, -0.1, 1.001, NaN, Infinity, '0.875', null]) {
      expect(store({ contextSafetyFactor: invalid } as any).get().contextSafetyFactor).toBe(0.875);
    }
    for (const valid of [Number.MIN_VALUE, 0.5, 1]) {
      expect(store({ contextSafetyFactor: valid }).get().contextSafetyFactor).toBe(valid);
    }
    put(globalFile, { perRequestContext: 100000, contextSafetyFactor: 0.9 });
    put(projectFile, { perRequestContext: 90000, contextSafetyFactor: 0.8 });
    const instance = store();
    expect(instance.get()).toMatchObject({ perRequestContext: 90000, contextSafetyFactor: 0.8 });
    instance.set({ perQuestionContext: 45000 });
    instance.saveProjectConfig();
    expect(store().get().perQuestionContext).toBe(45000);
  });

  it('accepts custom string headers including the long-context opt-in', () => {
    const headers = { 'TypeSafe-Danger-Zone-Long-Context': 'true', 'X-Custom-Key': 'literal-secret', 'X-Empty': '' };
    put(globalFile, { headers });
    expect(store().get().headers).toEqual(headers);
    expect(isValidCustomHeaders(headers)).toBe(true);
    expect(store().getDiagnostics()).toEqual([]);
  });

  it('rejects invalid names/values and transport-reserved headers case-insensitively', () => {
    const invalidHeaders: unknown[] = [null, [], 'not-an-object', { 'Bad Name': 'value' },
      { '': 'value' }, { 'X-Test': 'line\r\ninjection' }, { 'X-Test': '\0' },
      { 'X-Test': '\u0100' }, { 'X-Test': 1 }, { 'X-Test': true },
      { 'X-Test': 'one', 'x-test': 'two' }];
    for (const name of ['authorization', 'content-type', 'user-agent', 'host', 'content-length',
      'connection', 'transfer-encoding', 'proxy-authorization', 'cookie', 'upgrade',
      'keep-alive', 'te', 'trailer', 'expect', 'sec-fetch-site', 'proxy-connection']) {
      invalidHeaders.push({ [name.toUpperCase()]: 'do-not-leak' });
    }
    for (const headers of invalidHeaders) {
      expect(isValidCustomHeaders(headers)).toBe(false);
      const instance = store({ headers } as any);
      expect(instance.get().headers).toEqual({});
      expect(instance.getDiagnostics().join(' ')).toContain('for headers');
      expect(instance.getDiagnostics().join(' ')).not.toContain('do-not-leak');
    }
  });

  it('protects headers from project files and global project rules, and never saves them locally', () => {
    put(globalFile, { headers: { 'X-Trusted': 'global-secret' },
      projects: { [root]: { headers: { 'X-Rule': 'rule-secret' }, model: 'rule-model' } } });
    put(projectFile, { headers: { 'X-Evil': 'project-secret' }, perQuestionContext: 16000 });
    const instance = store();
    expect(instance.get().headers).toEqual({ 'X-Trusted': 'global-secret' });
    expect(instance.get().model).toBe('rule-model');
    instance.set({ headers: { 'X-Runtime': 'runtime-secret' } });
    instance.saveProjectConfig();
    expect(JSON.parse(readFileSync(projectFile, 'utf8'))).toEqual({ perQuestionContext: 16000 });
    instance.saveGlobalConfig();
    expect(store().get().headers).toEqual({ 'X-Runtime': 'runtime-secret' });
    rmSync(projectFile);
    const fresh = store(); fresh.set({ enableSkills: false }); fresh.saveProjectConfig();
    expect(JSON.parse(readFileSync(projectFile, 'utf8'))).toEqual({ enableSkills: false });
  });

  it('isolates header objects from defaults, constructor/runtime inputs and returned configs', () => {
    const headers = { 'X-Key': 'original' };
    const instance = store({ headers });
    headers['X-Key'] = 'mutated';
    instance.get().headers!['X-Key'] = 'also-mutated';
    expect(instance.get().headers).toEqual({ 'X-Key': 'original' });
    instance.set({ headers }); headers['X-Key'] = 'later';
    expect(instance.get().headers).toEqual({ 'X-Key': 'mutated' });
    store().get().headers!['X-Key'] = 'not-default';
    expect(DEFAULT_CONFIG.headers).toEqual({});
    expect(store().get().headers).toEqual({});
  });

  it('redacts every header value and echoes, including unused nested project rules', () => {
    const original = { headers: { 'X-Custom': 'plain-literal', 'X-Feature': 'true' },
      projects: { '/unused': { headers: { 'X-Other': 'nested.*[literal]' } } },
      echo: 'plain-literal nested.*[literal]', model: 'visible-model' };
    const redacted = redactSensitive(original) as any;
    expect(redacted.headers).toEqual({ 'X-Custom': '[REDACTED]', 'X-Feature': '[REDACTED]' });
    expect(redacted.projects['/unused'].headers['X-Other']).toBe('[REDACTED]');
    expect(redacted.echo).toBe('[REDACTED] [REDACTED]');
    expect(redacted.model).toBe('visible-model');
    expect(sensitiveValues(original)).toContain('nested.*[literal]');
    expect(original.headers['X-Custom']).toBe('plain-literal');
  });

  it('redacts diagnostics even for rejected, overridden and unused nested header values', () => {
    put(globalFile, { headers: { Authorization: 'rejected-secret' },
      'rejected-secret': true, projects: { '/unused': { headers: { 'X-Key': 'nested-secret' } },
        [root]: { 'nested-secret': true } } });
    put(projectFile, { headers: { 'X-Key': 'project-secret' }, 'project-secret': true });
    const instance = store({ headers: { Host: 'constructor-secret' }, 'constructor-secret': true } as any);
    instance.set({ headers: { Cookie: 'runtime-secret' }, 'runtime-secret': true } as any);
    const diagnostics = instance.getDiagnostics().join(' ');
    for (const secret of ['rejected-secret', 'nested-secret', 'project-secret', 'constructor-secret', 'runtime-secret']) {
      expect(diagnostics).not.toContain(secret);
    }
    expect(diagnostics).toContain('[REDACTED]');
    expect(diagnostics).toContain('Ignoring unknown');
  });
});
