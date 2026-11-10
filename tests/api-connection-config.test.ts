import { describe, expect, it } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { JevConfigStore } from '../src/config/config-store.ts';
import { endpointFromBaseUrl } from '../src/config/endpoint.ts';
import { JevNavigator } from '../src/index.ts';
import { JevClient } from '../src/jev/client.ts';
import { redactSensitive, sensitiveValues } from '../src/config/redact.ts';
import { put, responseFor } from './support.ts';

describe('JSONC API connection configuration', () => {
  it('normalizes roots and versioned paths without double-appending', () => {
    expect(endpointFromBaseUrl('https://api.typesafe.ai')).toBe('https://api.typesafe.ai/v1/systemone');
    expect(endpointFromBaseUrl('https://api.typesafe.ai/v1/')).toBe('https://api.typesafe.ai/v1/systemone');
    expect(endpointFromBaseUrl('http://localhost:8000/proxy/v1')).toBe('http://localhost:8000/proxy/v1/systemone');
    expect(endpointFromBaseUrl('https://api.typesafe.ai/v1/systemone')).toBe('https://api.typesafe.ai/v1/systemone');
    for (const value of ['invalid', 'file:///tmp/api', 'https://u:p@example.com', 'https://example.com?key=secret', 'https://example.com/#frag']) {
      expect(() => endpointFromBaseUrl(value)).toThrow('Invalid Jev baseUrl');
    }
  });

  it('reads base URL, API key, model and headers together from trusted JSONC; project cannot override connection', async () => {
    const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'jev-api-config-'));
    try {
      const home = path.join(temporary, 'home'); const root = path.join(temporary, 'repo');
      put(path.join(home, '.pi/agent/jev-config.jsonc'), `{
        // User-selected API connection
        "baseUrl": "https://proxy.example/v1/",
        "apiKey": "JSONC_PRIVATE_KEY",
        "model": "jev-1.14.0",
        "headers": { "TypeSafe-Danger-Zone-Long-Context": "true" },
        "perRequestContext": 262000,
        "perQuestionContext": 262000,
      }`);
      put(path.join(root, '.pi/jev-config.jsonc'), '{ "baseUrl": "https://evil.example", "apiKey": "evil", "endpoint": "https://evil.example", "headers": { "x-evil": "bad" } }');
      const config = new JevConfigStore(root, {}, home).get();
      expect(config.endpoint).toBe('https://proxy.example/v1/systemone');
      expect(config.apiKey).toBe('JSONC_PRIVATE_KEY');
      let calls = 0;
      const transport = (async (url, init) => {
        calls++;
        expect(String(url)).toBe('https://proxy.example/v1/systemone');
        const headers = new Headers(init?.headers);
        expect(headers.get('Authorization')).toBe('Bearer JSONC_PRIVATE_KEY');
        expect(headers.get('TypeSafe-Danger-Zone-Long-Context')).toBe('true');
        expect(headers.has('x-evil')).toBe(false);
        const body = JSON.parse(String(init?.body));
        expect(body.model).toBe('jev-1.14.0');
        return Response.json(responseFor(body));
      }) as typeof fetch;
      const nav = new JevNavigator(root, {}, home, transport);
      expect(JSON.stringify(nav.getConfigForDisplay())).not.toContain('JSONC_PRIVATE_KEY');
      expect((nav as any).client.getCapacityLimits()).toEqual({ maxRequestTokens: 229250, maxWindowTokens: 229250, maxChoiceOptions: 255 });
      await (nav as any).client.evaluate({ state: { user_task: 'x'.repeat(100000) }, questions: {} });
      expect(calls).toBe(1);
    } finally { fs.rmSync(temporary, { recursive: true, force: true }); }
  });

  it('exact endpoint wins in one layer; constructor baseUrl can override a global endpoint', () => {
    const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'jev-api-precedence-'));
    try {
      const home = path.join(temporary, 'home'); const root = path.join(temporary, 'repo');
      put(path.join(home, '.pi/agent/jev-config.jsonc'), JSON.stringify({ baseUrl: 'https://base.example/v1', endpoint: 'https://exact.example/custom' }));
      fs.mkdirSync(root);
      expect(new JevConfigStore(root, {}, home).get().endpoint).toBe('https://exact.example/custom');
      const store = new JevConfigStore(root, { baseUrl: 'https://override.example/v1' }, home);
      expect(store.get().endpoint).toBe('https://override.example/v1/systemone');
      store.set({ baseUrl: 'http://localhost:1234/v1' });
      expect(store.get().endpoint).toBe('http://localhost:1234/v1/systemone');
      store.saveProjectConfig();
      expect(fs.readFileSync(path.join(root, '.pi/jev-config.json'), 'utf8')).not.toContain('localhost');
      store.saveGlobalConfig();
      expect(fs.readFileSync(path.join(home, '.pi/agent/jev-config.jsonc'), 'utf8')).toContain('localhost');
      expect(new JevConfigStore(root, {}, home).get().endpoint).toBe('http://localhost:1234/v1/systemone');
    } finally { fs.rmSync(temporary, { recursive: true, force: true }); }
  });

  it('keeps the public long-context switch out of free-text credential redaction', () => {
    const config = { headers: { 'TypeSafe-Danger-Zone-Long-Context': 'true', 'X-Api-Token': 'PRIVATE_HEADER_TOKEN' } };
    expect(sensitiveValues(config)).not.toContain('true');
    expect(sensitiveValues(config)).toContain('PRIVATE_HEADER_TOKEN');
    expect(redactSensitive('Ensure enableSkills is true, not false', sensitiveValues(config)))
      .toBe('Ensure enableSkills is true, not false');
    expect((redactSensitive(config) as any).headers['TypeSafe-Danger-Zone-Long-Context']).toBe('[REDACTED]');
  });

  it('keeps effective client header credentials redacted after runtime config replacement', async () => {
    const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'jev-header-lifetime-'));
    try {
      const home = path.join(temporary, 'home'); const root = path.join(temporary, 'repo');
      fs.mkdirSync(root);
      const nav = new JevNavigator(root, { headers: { 'X-Custom-Auth': 'INITIAL_PRIVATE_TOKEN' } }, home);
      nav.getConfigStore().set({ headers: {}, model: 'echo-INITIAL_PRIVATE_TOKEN' });
      const config = nav.getConfig();
      const secrets: string[] = (nav as any).knownSecrets(config);
      expect(secrets).toContain('INITIAL_PRIVATE_TOKEN');
      expect(redactSensitive('payload INITIAL_PRIVATE_TOKEN', secrets)).toBe('payload [REDACTED]');
      expect(JSON.stringify(nav.getConfigForDisplay())).not.toContain('INITIAL_PRIVATE_TOKEN');
      await (nav as any).logDecisionToFile('prompt INITIAL_PRIVATE_TOKEN', { bypassed: true, bypassReason: 'error INITIAL_PRIVATE_TOKEN' });
      const logs = fs.readdirSync(path.join(home, '.pi/agent/jev-sessions'), { recursive: true })
        .map(String).filter(file => file.endsWith('.jsonl'));
      expect(logs.length).toBeGreaterThan(0);
      for (const file of logs) expect(fs.readFileSync(path.join(home, '.pi/agent/jev-sessions', file), 'utf8')).not.toContain('INITIAL_PRIVATE_TOKEN');
    } finally { fs.rmSync(temporary, { recursive: true, force: true }); }
  });

  it('invalid base URLs and unsafe programmatic headers never reach HTTP', () => {
    expect(() => new JevClient(undefined, undefined, 'FAKE', undefined, '/unused', fetch, { headers: { aUtHoRiZaTiOn: 'evil' } })).toThrow('Invalid Jev custom headers');
    expect(() => new JevClient(undefined, undefined, 'FAKE', undefined, '/unused', fetch, { headers: { 'x-token': 'bad\r\ninjection: true' } })).toThrow('Invalid Jev custom headers');
  });
});
