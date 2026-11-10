import { describe, expect, it } from 'bun:test';
import { JevClient } from '../src/jev/client.ts';
import { JevDualPipeline } from '../src/jev/pipeline.ts';
import { JevPrompter } from '../src/jev/prompter.ts';
import { estimateRequestCapacity, fitsRequest, partitionCatalog, partitionOverview, resolveCapacityLimits } from '../src/jev/capacity.ts';
import type { JevNavigatorConfig, JevSystemOneRequest } from '../src/types.ts';
import { responseFor } from './support.ts';

const longConfig: JevNavigatorConfig = {
  headers: { 'TypeSafe-Danger-Zone-Long-Context': 'true' },
  perRequestContext: 262000, perQuestionContext: 262000,
};
const inputs = { userPrompt: 'task', dsl: '[src]\n a.ts->A', estimatedTokens: 1,
  skills: [{ name: 'sop', path: '/skills/SKILL.md', description: 'x'.repeat(85000) }], memories: [], safetyRules: [] };

describe('configurable Jev context capacity and HTTP options', () => {
  it('retains defaults, applies safety factor and rejects invalid direct limits', () => {
    expect(resolveCapacityLimits()).toEqual({ maxRequestTokens: 56000, maxWindowTokens: 28000, maxChoiceOptions: 255 });
    expect(resolveCapacityLimits(longConfig)).toEqual({ maxRequestTokens: 229250, maxWindowTokens: 229250, maxChoiceOptions: 255 });
    expect(resolveCapacityLimits({ perRequestContext: 10000, perQuestionContext: 8000, contextSafetyFactor: 0.9, maxChoiceOptions: 2048 }))
      .toEqual({ maxRequestTokens: 9000, maxWindowTokens: 7200, maxChoiceOptions: 2048 });
    for (const config of [{ perRequestContext: 0 }, { perQuestionContext: 1.5 }, { contextSafetyFactor: 1.1 }, { contextSafetyFactor: NaN }, { maxChoiceOptions: 0 }, { maxChoiceOptions: 1.5 }]) {
      expect(() => resolveCapacityLimits(config)).toThrow('Invalid Jev context');
    }
  });

  it('sends custom model/header and permits a larger request only with matching local budgets', async () => {
    let calls = 0;
    const transport = (async (_url, init) => {
      calls++;
      const headers = new Headers(init?.headers);
      expect(headers.get('TypeSafe-Danger-Zone-Long-Context')).toBe('true');
      expect(headers.get('Authorization')).toBe('Bearer FAKE');
      expect(headers.get('Content-Type')).toBe('application/json');
      expect(headers.get('User-Agent')).toStartWith('pi-jev-navigator/');
      const body: JevSystemOneRequest = JSON.parse(String(init?.body));
      expect(body.model).toBe('jev-1.14.0');
      expect(body).not.toHaveProperty('headers');
      return Response.json(responseFor(body));
    }) as typeof fetch;
    const request = { state: { user_task: 'x'.repeat(100000) }, questions: {} };
    const client = new JevClient(undefined, 'jev-1.14.0', 'FAKE', undefined, '/unused', transport, longConfig);
    await client.evaluate(request);
    expect(calls).toBe(1);
    const headerOnly = new JevClient(undefined, 'jev-1.14.0', 'FAKE', undefined, '/unused', transport, { headers: longConfig.headers });
    await expect(headerOnly.evaluate(request)).rejects.toThrow('capacity');
    expect(calls).toBe(1);
  });

  it('uses the same custom budgets for unified routing and the final client guard', async () => {
    const requests: JevSystemOneRequest[] = [];
    const transport = (async (_url, init) => {
      const request = JSON.parse(String(init?.body)); requests.push(request);
      expect(fitsRequest(request, request.model, resolveCapacityLimits(longConfig))).toBe(true);
      return Response.json(responseFor(request));
    }) as typeof fetch;
    const client = new JevClient(undefined, 'test', 'FAKE', undefined, '/unused', transport, longConfig);
    const pipeline = new JevDualPipeline(client, new JevPrompter());
    const result = await pipeline.execute(inputs, longConfig);
    expect(result?.bypassed).not.toBe(true);
    expect(result?.pipelineMode).toBe('unified');
    expect(requests).toHaveLength(1);
    expect(estimateRequestCapacity(requests[0], 'test').windowTokens).toBeGreaterThan(28000);
  });

  it('smaller custom budgets trigger parallel routing and bounded batches without losing candidates', async () => {
    const config = { perRequestContext: 4000, perQuestionContext: 3000, contextSafetyFactor: 0.875 };
    const requests: JevSystemOneRequest[] = [];
    const transport = (async (_url, init) => {
      const request = JSON.parse(String(init?.body)); requests.push(request);
      expect(fitsRequest(request, request.model, resolveCapacityLimits(config))).toBe(true);
      return Response.json(responseFor(request));
    }) as typeof fetch;
    const client = new JevClient(undefined, 'test', 'FAKE', undefined, '/unused', transport);
    const pipeline = new JevDualPipeline(client, new JevPrompter());
    const skills = Array.from({ length: 30 }, (_, i) => ({ name: `s${i}`, path: `/s/${i}`, description: 'x'.repeat(500) }));
    const result = await pipeline.execute({ ...inputs, skills }, config);
    expect(result?.bypassed).not.toBe(true);
    expect(result?.pipelineMode).toBe('parallel');
    expect(requests.length).toBeGreaterThan(2);
    expect(requests.flatMap(r => Object.keys(r.questions).filter(id => id.startsWith('q2_skill_')))).toHaveLength(30);
  });

  it('both partitioners honor custom limits; the 255 choice cap remains independent', () => {
    const limits = resolveCapacityLimits({ perRequestContext: 1500, perQuestionContext: 1500 });
    const questions = Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`q${i}`, { type: 'noul' as const, instructions: 'x'.repeat(500) }]));
    const catalog = partitionCatalog({ state: { user_task: 'task' }, questions }, 'test', limits);
    expect(catalog.length).toBeGreaterThan(1);
    expect(catalog.flatMap(r => Object.keys(r.questions))).toHaveLength(20);
    const overview = partitionOverview({ state: { user_task: 'task', codebase_trie_map: '[src]\n' + Array.from({ length: 20 }, (_, i) => `${i} ${'x'.repeat(500)}`).join('\n') },
      questions: { q1_target_subsystem: { type: 'choice', instructions: 'choose', criteria: { src: 'src', none_or_new: 'none' } } } }, 'test', limits);
    expect(overview.length).toBeGreaterThan(1);
    for (const batch of [...catalog, ...overview]) expect(fitsRequest(batch, 'test', limits)).toBe(true);
    expect(fitsRequest({ state: { user_task: 'task' }, questions: { q: { type: 'choice', instructions: 'choose',
      criteria: Object.fromEntries(Array.from({ length: 256 }, (_, i) => [`c${i}`, 'choice'])) } } }, 'test', resolveCapacityLimits(longConfig))).toBe(false);
    expect(fitsRequest({ state: { user_task: 'task' }, questions: { q: { type: 'choice', instructions: 'choose',
      criteria: Object.fromEntries(Array.from({ length: 2048 }, (_, i) => [`c${i}`, 'choice'])) } } }, 'test', resolveCapacityLimits({ ...longConfig, maxChoiceOptions: 2048 }))).toBe(true);
    expect(fitsRequest({ state: { user_task: 'task' }, questions: { q: { type: 'choice', instructions: 'choose',
      criteria: Object.fromEntries(Array.from({ length: 2049 }, (_, i) => [`c${i}`, 'choice'])) } } }, 'test', resolveCapacityLimits({ ...longConfig, maxChoiceOptions: 2048 }))).toBe(false);
  });

  it('uses Qwen3.5 / encode_record calibrated estimation for clef-flash models', () => {
    const limits = resolveCapacityLimits({ perRequestContext: 64000, perQuestionContext: 64000, contextSafetyFactor: 0.95, maxChoiceOptions: 2048 });
    expect(limits).toEqual({ maxRequestTokens: 60800, maxWindowTokens: 60800, maxChoiceOptions: 2048 });

    // 1. Pure ASCII CodeGraph DSL is ~4.4 bytes/token in Qwen3.5 (previously overestimated by ~48% at 2.85 B/tok)
    const dslOnly = {
      state: { user_task: 'refactor router', codebase_trie_map: '[src]\n' + Array.from({ length: 500 }, (_, i) => ` file${i}.ts->ExportedSymbol${i} HelperFunction${i}`).join('\n') },
      questions: { q1: { type: 'choice' as const, instructions: 'pick target', criteria: { src: 'src', none_or_new: 'none' } } },
    };
    const clefDslEst = estimateRequestCapacity(dslOnly, 'clef-flash');
    const legacyDslEst = estimateRequestCapacity(dslOnly, 'jev-latest');
    expect(clefDslEst.totalTokens).toBeLessThan(legacyDslEst.totalTokens);

    // 2. Many noul questions without criteria account for encode_record's 81-token per-question template expansion
    const manySkills = {
      state: { user_task: '任务测试', skill_policy: 'Judge each skill independently.' },
      questions: Object.fromEntries(Array.from({ length: 140 }, (_, i) => [`q2_skill_${i}`, {
        type: 'noul' as const,
        instructions: { question: 'Apply state.skill_policy.', candidate: { name: `skill-${i}`, description: '简短说明', path: `~/.pi/agent/skills/s-${i}` } },
      }])),
    };
    const clefSkillsEst = estimateRequestCapacity(manySkills, 'clef-flash');
    const legacySkillsEst = estimateRequestCapacity(manySkills, 'jev-latest');
    expect(clefSkillsEst.totalTokens).toBeGreaterThan(legacySkillsEst.totalTokens);
  });
});
