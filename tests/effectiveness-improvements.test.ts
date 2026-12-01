import { describe, expect, it, mock } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { JevConfigStore, DEFAULT_CONFIG } from '../src/config/config-store.ts';
import { JevNavigator, EvaluationOptions } from '../src/index.ts';
import register from '../src/index.ts';
import { JevClient } from '../src/jev/client.ts';
import { JevPrompter } from '../src/jev/prompter.ts';
import { JevDualPipeline } from '../src/jev/pipeline.ts';
import { collectLoadedSkillPaths, computeSkillOutcome, normalizeSkillPath } from '../src/skills/loaded-skills.ts';
import { collectLoadedMemoryRules, normalizeMemoryRule } from '../src/memory/loaded-memories.ts';
import { DatabaseSync } from 'node:sqlite';
import type { DispatchDecision, JevNavigatorConfig, SkillSummary } from '../src/types.ts';

function tempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'jev-eff-test-'));
}

describe('effectiveness improvements: caps, budgets, skill dedup, and outcome telemetry', () => {
  it('preserves default config values while raising caps', () => {
    expect(DEFAULT_CONFIG.timeoutMs).toBe(1500);
    expect(DEFAULT_CONFIG.embeddingTimeoutMs).toBe(300);
    expect(DEFAULT_CONFIG.skipLoadedSkills).toBe(true);
    expect(DEFAULT_CONFIG.skipLoadedMemories).toBe(true);
    expect((DEFAULT_CONFIG as any).routingBudgetMs).toBeUndefined();

    const home = tempDir();
    const proj = tempDir();
    const store = new JevConfigStore(proj, {}, home);

    // embeddingTimeoutMs clamps to 3000ms
    store.set({ embeddingTimeoutMs: 5000 });
    expect(store.get().embeddingTimeoutMs).toBe(3000);

    // routingBudgetMs clamps to 15000ms
    store.set({ routingBudgetMs: 25000 });
    expect(store.get().routingBudgetMs).toBe(15000);

    // positive safe integer check
    store.set({ routingBudgetMs: 8000 });
    expect(store.get().routingBudgetMs).toBe(8000);

    // skipLoadedSkills toggle
    store.set({ skipLoadedSkills: false });
    expect(store.get().skipLoadedSkills).toBe(false);

    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(proj, { recursive: true, force: true });
  });

  it('enforces 10000ms hard ceiling on JevClient and JevDualPipeline', async () => {
    let capturedTimeout = 0;
    const client = new JevClient('https://api.typesafe.ai/v1/systemone', 'test-key', 'jev-latest', async (_url, init) => {
      return new Response(JSON.stringify({
        model: 'jev-1.13.0',
        answers: {},
        usage: { input_tokens: 10, output_tokens: 5 },
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    });

    // Directly evaluate with 20000ms -> should clamp to 10000ms
    // We can spy on setTimeout or test pipeline budget
    const pipeline = new JevDualPipeline(client, new JevPrompter());
    let calledRemaining = 0;
    (client as any).evaluate = async (_req: any, timeoutMs: number) => {
      capturedTimeout = timeoutMs;
      return {
        response: { model: 'jev-1.13.0', answers: {}, usage: { input_tokens: 10, output_tokens: 5 } },
        latencyMs: 10,
      };
    };

    await pipeline.execute({
      userPrompt: 'test prompt',
      dsl: '',
      estimatedTokens: 0,
      skills: [],
      memories: [],
      safetyRules: [],
    }, { timeoutMs: 20000 });

    expect(capturedTimeout).toBeLessThanOrEqual(10000);
    expect(capturedTimeout).toBeGreaterThan(9000);
  });

  it('fails open when routingBudgetMs is exceeded and bounds pipeline deadline', async () => {
    const home = tempDir();
    const proj = tempDir();
    fs.mkdirSync(path.join(home, '.pi', 'agent', 'secrets'), { recursive: true });
    fs.writeFileSync(path.join(home, '.pi', 'agent', 'secrets', 'jev.key'), 'test-key', { mode: 0o600 });

    // Mock transport that takes 200ms
    let evaluated = false;
    let receivedDeadline = 0;
    const slowTransport = async () => {
      evaluated = true;
      await new Promise((r) => setTimeout(r, 200));
      return new Response(JSON.stringify({
        model: 'jev-1.13.0',
        answers: {},
        usage: { input_tokens: 10, output_tokens: 5 },
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    };

    const nav = new JevNavigator(proj, {
      routingBudgetMs: 50, // very tight budget
      timeoutMs: 5000,
    }, home, slowTransport as any);

    // Mock client evaluate to inspect budget
    const decision = await nav.evaluatePrompt('optimize query performance');
    // Should fail open with null
    expect(decision).toBeNull();

    // Check telemetry log for bypass reason 'routing budget exceeded'
    const logDir = path.join(home, '.pi', 'agent', 'jev-sessions');
    const files = fs.readdirSync(logDir, { recursive: true })
      .filter((f) => String(f).endsWith('.jsonl')) as string[];
    expect(files.length).toBeGreaterThan(0);
    const logContent = fs.readFileSync(path.join(logDir, files[0]), 'utf8');
    const records = logContent.split('\n').filter(Boolean).map((l) => JSON.parse(l));
    const bypassRec = records.find((r) => r.bypassed && r.bypass_reason === 'routing budget exceeded');
    expect(bypassRec).toBeDefined();
    expect(bypassRec.timing).toBeDefined();
    expect(bypassRec.timing.total_ms).toBeGreaterThanOrEqual(40);

    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(proj, { recursive: true, force: true });
  });

  describe('skipLoadedSkills', () => {
    it('collectLoadedSkillPaths ignores reads before latest compaction and error toolResults', () => {
      const home = tempDir();
      const skillA = path.join(home, 'skills', 'skill-a', 'SKILL.md');
      const skillB = path.join(home, 'skills', 'skill-b', 'SKILL.md');
      const skillC = path.join(home, 'skills', 'skill-c', 'SKILL.md');
      const skillErr = path.join(home, 'skills', 'skill-err', 'SKILL.md');
      fs.mkdirSync(path.dirname(skillA), { recursive: true });
      fs.mkdirSync(path.dirname(skillB), { recursive: true });
      fs.mkdirSync(path.dirname(skillC), { recursive: true });
      fs.mkdirSync(path.dirname(skillErr), { recursive: true });
      fs.writeFileSync(skillA, '# Skill A');
      fs.writeFileSync(skillB, '# Skill B');
      fs.writeFileSync(skillC, '# Skill C');
      fs.writeFileSync(skillErr, '# Skill Err');

      const branch = [
        // Read skillA before compaction -> should be ignored
        { type: 'message', message: { role: 'assistant', content: [{ type: 'toolCall', id: 'c1', name: 'read', arguments: { path: skillA } }] } },
        { type: 'message', message: { role: 'toolResult', toolCallId: 'c1', isError: false } },
        // Compaction entry
        { type: 'compaction', summary: 'Compacted earlier context' },
        // Read skillB after compaction with success
        { type: 'message', message: { role: 'assistant', content: [{ type: 'toolCall', id: 'c2', name: 'read', arguments: { path: skillB } }] } },
        { type: 'message', message: { role: 'toolResult', toolCallId: 'c2', isError: false } },
        // Read skillErr with error -> should be ignored
        { type: 'message', message: { role: 'assistant', content: [{ type: 'toolCall', id: 'c3', name: 'read', arguments: { path: skillErr } }] } },
        { type: 'message', message: { role: 'toolResult', toolCallId: 'c3', isError: true } },
        // Read skillC after compaction via codemode tools.read({ path: ... })
        { type: 'message', message: { role: 'assistant', content: [{ type: 'toolCall', id: 'c4', name: 'codemode', arguments: { code: `const res = await Promise.allSettled([tools.read({ path: ${JSON.stringify(skillC)} })]);` } }] } },
        { type: 'message', message: { role: 'toolResult', toolCallId: 'c4' } }, // isError undefined = non-error
      ];

      const loaded = collectLoadedSkillPaths(branch, home);
      expect(loaded.has(normalizeSkillPath(skillA, home))).toBe(false);
      expect(loaded.has(normalizeSkillPath(skillB, home))).toBe(true);
      expect(loaded.has(normalizeSkillPath(skillErr, home))).toBe(false);
      expect(loaded.has(normalizeSkillPath(skillC, home))).toBe(true);

      // Inline <skill name="..." location="..."> expanded in user message after compaction
      const branchWithInline = [
        ...branch,
        { type: 'message', message: { role: 'user', content: `<skill name="skill-a" location="${skillA}">
# Skill A
</skill>
run this` } },
      ];
      const loadedInline = collectLoadedSkillPaths(branchWithInline, home);
      expect(loadedInline.has(normalizeSkillPath(skillA, home))).toBe(true);

      fs.rmSync(home, { recursive: true, force: true });
    });

    it('filters out loaded skills from candidate list when skipLoadedSkills is true and logs telemetry', async () => {
      const home = tempDir();
      const proj = tempDir();
      fs.mkdirSync(path.join(home, '.pi', 'agent', 'secrets'), { recursive: true });
      fs.writeFileSync(path.join(home, '.pi', 'agent', 'secrets', 'jev.key'), 'test-key', { mode: 0o600 });

      const skill1: SkillSummary = { name: 'skill-alpha', description: 'Alpha SOP', path: '/path/to/alpha/SKILL.md' };
      const skill2: SkillSummary = { name: 'skill-beta', description: 'Beta SOP', path: '/path/to/beta/SKILL.md' };

      let seenCandidateNames: string[] = [];
      const mockTransport = async (_url: any, init: any) => {
        const body = JSON.parse(init.body);
        const questions = body.questions || {};
        seenCandidateNames = Object.keys(questions)
          .filter((k) => k.startsWith('q2_skill_'))
          .map((k) => questions[k].instructions?.candidate?.name);

        const answers: Record<string, any> = {};
        for (const [k, q] of Object.entries(questions) as [string, any][]) {
          if (q.type === 'noul') answers[k] = { type: 'noul', noul: 0.85 };
          else if (q.type === 'choice') answers[k] = { type: 'choice', choice: 'standard_safe', confidence: 1 };
          else if (q.type === 'score') answers[k] = { type: 'score', score: 1, confidence: 1 };
        }
        return new Response(JSON.stringify({
          model: 'jev-1.13.0',
          answers,
          usage: { input_tokens: 100, output_tokens: 50 },
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      };

      const nav = new JevNavigator(proj, { skipLoadedSkills: true }, home, mockTransport as any);

      // Pass loadedSkillPaths with skill1
      const loadedSkillPaths = new Set([normalizeSkillPath(skill1.path, home)]);
      const decision = await nav.evaluatePrompt('run SOP', [], undefined, {
        skills: [skill1, skill2],
        loadedSkillPaths,
      });

      expect(decision).toBeDefined();
      expect(seenCandidateNames).toEqual(['skill-beta']); // skill-alpha filtered out!
      expect(decision?.activatedSkills?.map((s) => s.name)).toEqual(['skill-beta']);

      // Check telemetry log for skills_skipped_loaded: 1
      const logDir = path.join(home, '.pi', 'agent', 'jev-sessions');
      const files = fs.readdirSync(logDir, { recursive: true })
        .filter((f) => String(f).endsWith('.jsonl')) as string[];
      const logContent = fs.readFileSync(path.join(logDir, files[0]), 'utf8');
      const rec = JSON.parse(logContent.trim().split('\n').pop()!);
      expect(rec.skills_skipped_loaded).toBe(1);
      expect(rec.skill_candidates).toBe(1);

      fs.rmSync(home, { recursive: true, force: true });
      fs.rmSync(proj, { recursive: true, force: true });
    });

    it('does not filter loaded skills when skipLoadedSkills is false', async () => {
      const home = tempDir();
      const proj = tempDir();
      fs.mkdirSync(path.join(home, '.pi', 'agent', 'secrets'), { recursive: true });
      fs.writeFileSync(path.join(home, '.pi', 'agent', 'secrets', 'jev.key'), 'test-key', { mode: 0o600 });

      const skill1: SkillSummary = { name: 'skill-alpha', description: 'Alpha SOP', path: '/path/to/alpha/SKILL.md' };
      const skill2: SkillSummary = { name: 'skill-beta', description: 'Beta SOP', path: '/path/to/beta/SKILL.md' };

      let seenCandidateNames: string[] = [];
      const mockTransport = async (_url: any, init: any) => {
        const body = JSON.parse(init.body);
        const questions = body.questions || {};
        seenCandidateNames = Object.keys(questions)
          .filter((k) => k.startsWith('q2_skill_'))
          .map((k) => questions[k].instructions?.candidate?.name);

        const answers: Record<string, any> = {};
        for (const [k, q] of Object.entries(questions) as [string, any][]) {
          if (q.type === 'noul') answers[k] = { type: 'noul', noul: 0.85 };
          else if (q.type === 'choice') answers[k] = { type: 'choice', choice: 'standard_safe', confidence: 1 };
          else if (q.type === 'score') answers[k] = { type: 'score', score: 1, confidence: 1 };
        }
        return new Response(JSON.stringify({
          model: 'jev-1.13.0',
          answers,
          usage: { input_tokens: 100, output_tokens: 50 },
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      };

      const nav = new JevNavigator(proj, { skipLoadedSkills: false }, home, mockTransport as any);

      // Even with loadedSkillPaths passed, disabled setting retains all
      const loadedSkillPaths = new Set([normalizeSkillPath(skill1.path, home)]);
      const decision = await nav.evaluatePrompt('run SOP', [], undefined, {
        skills: [skill1, skill2],
        loadedSkillPaths,
      });

      expect(decision).toBeDefined();
      expect(seenCandidateNames).toEqual(['skill-alpha', 'skill-beta']);

      fs.rmSync(home, { recursive: true, force: true });
      fs.rmSync(proj, { recursive: true, force: true });
    });
  });

  describe('telemetry calibration: skill_scores, timing, and outcome record', () => {
    it('records skill_scores (noul >= 0.3 sorted desc max 20) and timing breakdown', async () => {
      const home = tempDir();
      const proj = tempDir();
      fs.mkdirSync(path.join(home, '.pi', 'agent', 'secrets'), { recursive: true });
      fs.writeFileSync(path.join(home, '.pi', 'agent', 'secrets', 'jev.key'), 'test-key', { mode: 0o600 });

      const skills: SkillSummary[] = [
        { name: 'low-skill', description: 'Low', path: '/low/SKILL.md' }, // 0.15 -> excluded (< 0.3)
        { name: 'mid-skill', description: 'Mid', path: '/mid/SKILL.md' }, // 0.45
        { name: 'high-skill', description: 'High', path: '/high/SKILL.md' }, // 0.82
        { name: 'good-skill', description: 'Good', path: '/good/SKILL.md' }, // 0.65
      ];

      const mockTransport = async (_url: any, init: any) => {
        const body = JSON.parse(init.body);
        const questions = body.questions || {};
        const answers: Record<string, any> = {};
        for (const [k, q] of Object.entries(questions) as [string, any][]) {
          if (k === 'q2_skill_0') answers[k] = { type: 'noul', noul: 0.15 };
          else if (k === 'q2_skill_1') answers[k] = { type: 'noul', noul: 0.45 };
          else if (k === 'q2_skill_2') answers[k] = { type: 'noul', noul: 0.82 };
          else if (k === 'q2_skill_3') answers[k] = { type: 'noul', noul: 0.65 };
          else if (q.type === 'choice') answers[k] = { type: 'choice', choice: 'standard_safe', confidence: 1 };
          else if (q.type === 'score') answers[k] = { type: 'score', score: 1, confidence: 1 };
        }
        return new Response(JSON.stringify({
          model: 'jev-1.13.0',
          answers,
          usage: { input_tokens: 100, output_tokens: 50 },
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      };

      const nav = new JevNavigator(proj, {}, home, mockTransport as any);
      const decision = await nav.evaluatePrompt('test query', [], undefined, { skills });

      expect(decision).toBeDefined();
      expect(decision?.skillScores).toEqual([
        { name: 'high-skill', p: 0.82 },
        { name: 'good-skill', p: 0.65 },
        { name: 'mid-skill', p: 0.45 },
      ]);
      expect(decision?.timing).toBeDefined();
      expect(decision?.timing?.total_ms).toBeGreaterThanOrEqual(0);

      // Check log line
      const logDir = path.join(home, '.pi', 'agent', 'jev-sessions');
      const files = fs.readdirSync(logDir, { recursive: true })
        .filter((f) => String(f).endsWith('.jsonl')) as string[];
      const logContent = fs.readFileSync(path.join(logDir, files[0]), 'utf8');
      const rec = JSON.parse(logContent.trim().split('\n').pop()!);
      expect(rec.skill_scores).toEqual([
        { name: 'high-skill', p: 0.82 },
        { name: 'good-skill', p: 0.65 },
        { name: 'mid-skill', p: 0.45 },
      ]);
      expect(rec.timing).toBeDefined();
      expect(typeof rec.timing.collect_ms).toBe('number');
      expect(typeof rec.timing.vector_ms).toBe('number');
      expect(typeof rec.timing.jev_ms).toBe('number');
      expect(typeof rec.timing.total_ms).toBe('number');

      fs.rmSync(home, { recursive: true, force: true });
      fs.rmSync(proj, { recursive: true, force: true });
    });

    it('writes outcome record on agent_settled when a run has a non-bypassed decision', async () => {
      const home = tempDir();
      const proj = tempDir();
      fs.mkdirSync(path.join(home, '.pi', 'agent', 'secrets'), { recursive: true });
      fs.writeFileSync(path.join(home, '.pi', 'agent', 'secrets', 'jev.key'), 'test-key', { mode: 0o600 });

      const events = new Map<string, any[]>();
      const piMock: any = {
        on(event: string, fn: any) {
          const list = events.get(event) ?? [];
          list.push(fn);
          events.set(event, list);
        },
        appendEntry: mock(() => {}),
        registerFlag: mock(() => {}),
        registerCommand: mock(() => {}),
      };

      const mockTransport = async (_url: any, init: any) => {
        const body = JSON.parse(init.body);
        const questions = body.questions || {};
        const answers: Record<string, any> = {};
        for (const [k, q] of Object.entries(questions) as [string, any][]) {
          if (q.type === 'noul') answers[k] = { type: 'noul', noul: 0.90 };
          else if (q.type === 'choice') answers[k] = { type: 'choice', choice: 'standard_safe', confidence: 1 };
          else if (q.type === 'score') answers[k] = { type: 'score', score: 1, confidence: 1 };
        }
        return new Response(JSON.stringify({
          model: 'jev-1.13.0',
          answers,
          usage: { input_tokens: 10, output_tokens: 5 },
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      };

      const nav = new JevNavigator(proj, {}, home, mockTransport as any);
      register(piMock, () => nav);

      const branch: any[] = [
        { type: 'message', id: 'u1', message: { role: 'user', content: 'Do task with git' } },
      ];

      const ctx: any = {
        cwd: proj,
        hasUI: false,
        sessionManager: {
          getSessionId: () => 'sess-1234',
          getSessionFile: () => path.join(home, 'session.jsonl'),
          getBranch: () => branch,
        },
      };

      // 1. before_agent_start
      const beforeHandler = events.get('before_agent_start')![0];
      await beforeHandler({
        prompt: 'Do task with git',
        systemPromptOptions: {
          skills: [{ name: 'git-push', description: 'Git SOP', filePath: '/skills/git-push/SKILL.md' }],
        },
      }, ctx);

      // 2. context_with_system (resolves routing promise)
      const contextHandler = events.get('context_with_system')![0];
      await contextHandler({
        messages: [{ role: 'user', content: 'Do task with git' }],
      }, ctx);

      // Model executes tools during this turn:
      branch.push(
        // Tool read followed git-push
        {
          type: 'message', id: 'a1',
          message: { role: 'assistant', content: [{ type: 'toolCall', id: 'tc1', name: 'read', arguments: { path: '/skills/git-push/SKILL.md' } }] },
        },
        { type: 'message', id: 'tr1', message: { role: 'toolResult', toolCallId: 'tc1', isError: false } },
        // Tool read unrecommended debug-cpa
        {
          type: 'message', id: 'a2',
          message: { role: 'assistant', content: [{ type: 'toolCall', id: 'tc2', name: 'read', arguments: { path: '/skills/debug-cpa/SKILL.md' } }] },
        },
        { type: 'message', id: 'tr2', message: { role: 'toolResult', toolCallId: 'tc2', isError: false } },
      );

      // 3. agent_settled
      const settledHandler = events.get('agent_settled')![0];
      await settledHandler({}, ctx);

      // Verify that an outcome line was written to jev-sessions
      const logDir = path.join(home, '.pi', 'agent', 'jev-sessions');
      const files = fs.readdirSync(logDir, { recursive: true })
        .filter((f) => String(f).endsWith('.jsonl')) as string[];
      const logContent = fs.readFileSync(path.join(logDir, files[0]), 'utf8');
      const lines = logContent.trim().split('\n').map((l) => JSON.parse(l));
      const outcome = lines.find((l) => l.type === 'outcome');

      expect(outcome).toBeDefined();
      expect(outcome.session_id).toBe('sess-1234');
      expect(outcome.prompt).toBe('Do task with git');
      expect(outcome.recommended_skills).toEqual(['git-push']);
      expect(outcome.read_skills).toContain('git-push');
      expect(outcome.read_skills).toContain('debug-cpa');
      expect(outcome.followed).toEqual(['git-push']);
      expect(outcome.unrecommended_reads).toEqual(['debug-cpa']);

      fs.rmSync(home, { recursive: true, force: true });
      fs.rmSync(proj, { recursive: true, force: true });
    });

    it('records outcomes only for injected steering runs and never for unconsumed steering prompts', async () => {
      const home = tempDir();
      const proj = tempDir();
      fs.mkdirSync(path.join(home, '.pi', 'agent', 'secrets'), { recursive: true });
      fs.writeFileSync(path.join(home, '.pi', 'agent', 'secrets', 'jev.key'), 'test-key', { mode: 0o600 });

      const events = new Map<string, any[]>();
      const piMock: any = {
        on(event: string, fn: any) {
          const list = events.get(event) ?? [];
          list.push(fn);
          events.set(event, list);
        },
        appendEntry: mock(() => {}),
        registerFlag: mock(() => {}),
        registerCommand: mock(() => {}),
      };

      const mockTransport = async (_url: any, init: any) => {
        const body = JSON.parse(init.body);
        const questions = body.questions || {};
        const answers: Record<string, any> = {};
        for (const [k, q] of Object.entries(questions) as [string, any][]) {
          if (q.type === 'noul') answers[k] = { type: 'noul', noul: 0.90 };
          else if (q.type === 'choice') answers[k] = { type: 'choice', choice: 'standard_safe', confidence: 1 };
          else if (q.type === 'score') answers[k] = { type: 'score', score: 1, confidence: 1 };
        }
        return new Response(JSON.stringify({
          model: 'jev-1.13.0',
          answers,
          usage: { input_tokens: 10, output_tokens: 5 },
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      };

      const nav = new JevNavigator(proj, {}, home, mockTransport as any);
      register(piMock, () => nav);

      const branch: any[] = [
        { type: 'message', id: 'u1', message: { role: 'user', content: 'Main user prompt' } },
      ];

      const ctx: any = {
        cwd: proj,
        hasUI: false,
        sessionManager: {
          getSessionId: () => 'sess-steering-test',
          getSessionFile: () => path.join(home, 'session-steering.jsonl'),
          getBranch: () => branch,
        },
      };

      // 1. Queue two steering inputs
      const inputHandler = events.get('input')![0];
      await inputHandler({
        text: 'Steering prompt 1 (will be injected)',
        streamingBehavior: 'followup',
      }, ctx);

      await inputHandler({
        text: 'Steering prompt 2 (will remain unconsumed)',
        streamingBehavior: 'followup',
      }, ctx);

      // 2. context_with_system consumes ONLY Steering prompt 1
      const contextHandler = events.get('context_with_system')![0];
      await contextHandler({
        messages: [
          { role: 'user', content: 'Main user prompt' },
          { role: 'user', content: 'Steering prompt 1 (will be injected)' },
        ],
      }, ctx);

      // Settle
      const settledHandler = events.get('agent_settled')![0];
      await settledHandler({}, ctx);

      // Verify outcomes written: should contain prompt 1, but NEVER prompt 2
      const logDir = path.join(home, '.pi', 'agent', 'jev-sessions');
      const files = fs.readdirSync(logDir, { recursive: true })
        .filter((f) => String(f).endsWith('.jsonl')) as string[];
      const logContent = fs.readFileSync(path.join(logDir, files[0]), 'utf8');
      const outcomeLines = logContent.trim().split('\n')
        .map((l) => JSON.parse(l))
        .filter((l) => l.type === 'outcome');

      const promptsRecorded = outcomeLines.map((o) => o.prompt);
      expect(promptsRecorded).toContain('Steering prompt 1 (will be injected)');
      expect(promptsRecorded).not.toContain('Steering prompt 2 (will remain unconsumed)');

      fs.rmSync(home, { recursive: true, force: true });
      fs.rmSync(proj, { recursive: true, force: true });
    });

    it('resolves relative skill paths against session cwd and matches by path even when skill name differs from dir name', () => {
      const workspace = tempDir();
      const relativeSkillDir = path.join(workspace, 'custom-skills', 'dir-differs');
      const skillFile = path.join(relativeSkillDir, 'SKILL.md');
      fs.mkdirSync(relativeSkillDir, { recursive: true });
      fs.writeFileSync(skillFile, '# Skill Content');

      // Relative path from workspace
      const relPath = 'custom-skills/dir-differs/SKILL.md';

      // 1. normalizeSkillPath resolves relative path against session cwd
      const normalized = normalizeSkillPath(relPath, workspace);
      expect(normalized).toBe(fs.realpathSync(skillFile));

      // 2. collectLoadedSkillPaths uses session cwd to resolve relative toolCall paths
      const branch: any[] = [
        {
          type: 'message',
          message: {
            role: 'assistant',
            content: [{ type: 'toolCall', id: 'call_rel', name: 'read', arguments: { path: relPath } }],
          },
        },
        {
          type: 'message',
          message: { role: 'toolResult', toolCallId: 'call_rel', isError: false },
        },
      ];
      const loaded = collectLoadedSkillPaths(branch, workspace);
      expect(loaded.has(fs.realpathSync(skillFile))).toBe(true);

      // 3. computeSkillOutcome matches by path, reporting canonical skill name even if different from dir name
      const recommended = [
        { name: 'canonical-skill-name', path: relPath }, // name differs from 'dir-differs'
      ];
      const outcome = computeSkillOutcome(branch, null, recommended, workspace);
      expect(outcome.recommendedSkills).toEqual(['canonical-skill-name']);
      expect(outcome.readSkills).toEqual(['canonical-skill-name']);
      expect(outcome.followed).toEqual(['canonical-skill-name']);
      expect(outcome.unrecommendedReads).toEqual([]);

      fs.rmSync(workspace, { recursive: true, force: true });
    });
  });
  describe('skipLoadedMemories', () => {
    it('collectLoadedMemoryRules extracts active post-compaction tail guards and successful memory_add/memory_replace rules', () => {
      const ruleBeforeCompaction = '旧上下文记忆：在 compaction 之前注入的规则';
      const ruleInTail1 = '本地与上游多模态/音频支持边界：\n   - 视觉 vs 音频：Spark 原生支持视觉图片\n   - ASR 与 TTS：推荐 gemini-3.8-flash';
      const ruleInTail2 = '音频与验证码转写规范：音频转写文字（ASR）直接读取源文件转 Base64';
      const ruleAdded = '音频长对话处理范式：严禁用 ffmpeg 转码或分段切分，直接读取源文件转 Base64';
      const ruleFailedReplace = '这条失败的 memory_replace 不应当被视为已加载';

      const branch = [
        { id: 'u0', type: 'message', message: { role: 'user', content: 'earlier prompt' } },
        {
          id: 't0',
          type: 'custom',
          customType: 'jev-navigation-tail-v1',
          data: {
            userEntryId: 'u0',
            guidance: `\n\n---\n[System One Navigation Context | Powered by TypeSafe Jev]\n• Active Memory Guard:\n  [memory] ${ruleBeforeCompaction}\n[Hermes scope=global; created=2026-08-05; last=2026-11-10]\n---`,
          },
        },
        { id: 'comp1', type: 'compaction', summary: 'Compacted earlier turns' },
        { id: 'u1', type: 'message', message: { role: 'user', content: 'turn 1 after compaction' } },
        {
          id: 't1',
          type: 'custom',
          customType: 'jev-navigation-tail-v1',
          data: {
            userEntryId: 'u1',
            guidance: [
              '',
              '---',
              '[System One Navigation Context | Powered by TypeSafe Jev]',
              '• Active Memory Guard:',
              `  [memory] ${ruleInTail1}`,
              '[Hermes scope=global; created=2026-08-05; last=2026-11-10]',
              `  [memory] ${ruleInTail2}`,
              '[Hermes scope=global; created=2026-08-05; last=2026-11-10]',
              '---',
            ].join('\n'),
          },
        },
        {
          id: 'a1',
          type: 'message',
          message: {
            role: 'assistant',
            content: [
              {
                type: 'toolCall',
                id: 'call_fail',
                name: 'codemode',
                arguments: {
                  code: `await tools.memory_replace({ target: "failure", old_text: "old", content: ${JSON.stringify(ruleFailedReplace)} });`,
                },
              },
            ],
          },
        },
        {
          id: 'tr1',
          type: 'message',
          message: {
            role: 'toolResult',
            toolCallId: 'call_fail',
            isError: false,
            content: 'Script failed\nError: {"success":false,"error":"Refusing replace"}',
          },
        },
        {
          id: 'a2',
          type: 'message',
          message: {
            role: 'assistant',
            content: [
              {
                type: 'toolCall',
                id: 'call_ok',
                name: 'codemode',
                arguments: {
                  code: `await tools.memory_add({ target: "failure", category: "convention", content: ${JSON.stringify(ruleAdded)} });`,
                },
              },
            ],
          },
        },
        {
          id: 'tr2',
          type: 'message',
          message: {
            role: 'toolResult',
            toolCallId: 'call_ok',
            isError: false,
            content: '{"success":true,"target":"failure","message":"Failure memory saved: convention"}',
          },
        },
      ];

      const loaded = collectLoadedMemoryRules(branch);
      expect(loaded.has(normalizeMemoryRule(ruleBeforeCompaction))).toBe(false);
      expect(loaded.has(normalizeMemoryRule(ruleInTail1))).toBe(true);
      expect(loaded.has(normalizeMemoryRule(ruleInTail2))).toBe(true);
      expect(loaded.has(normalizeMemoryRule(ruleFailedReplace))).toBe(false);
      expect(loaded.has(normalizeMemoryRule(`[convention] ${ruleAdded} — Failed: 切分音频导致误判`))).toBe(true);
      expect(normalizeMemoryRule('成本列展示 `cost_breakdown` 扣费明细')).toBe(normalizeMemoryRule('成本列展示 cost_breakdown 扣费明细'));
    });

    it('filters out already-loaded memories in HermesMemoryRetriever and JevNavigator when skipLoadedMemories is true', async () => {
      const home = tempDir();
      const proj = tempDir();
      fs.mkdirSync(path.join(home, '.pi', 'agent', 'secrets'), { recursive: true });
      fs.writeFileSync(path.join(home, '.pi', 'agent', 'secrets', 'jev.key'), 'test-key', { mode: 0o600 });

      const memDir = path.join(home, '.pi', 'agent', 'pi-hermes-memory');
      fs.mkdirSync(memDir, { recursive: true });
      const dbFile = path.join(memDir, 'sessions.db');
      const db = new DatabaseSync(dbFile);
      db.exec(`
        CREATE TABLE memories (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          project TEXT,
          target TEXT NOT NULL,
          category TEXT,
          content TEXT NOT NULL,
          created TEXT NOT NULL,
          last_referenced TEXT NOT NULL
        );
        CREATE VIRTUAL TABLE memory_fts USING fts5(content, content='memories', content_rowid='id', tokenize='trigram');
      `);
      const rule1 = '音频转写规范：gemini-3.8-flash 必须使用 inline_data 一次性传入完整音频';
      const rule2 = '多模态边界：gemini-3.8-flash 支持音频转写，glm-5.3-flash-unc 仅支持视觉图片';
      db.prepare('INSERT INTO memories (id, project, target, category, content, created, last_referenced) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(101, null, 'memory', null, rule1, '2026-08-05', '2026-11-10');
      db.prepare('INSERT INTO memories (id, project, target, category, content, created, last_referenced) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(102, null, 'memory', null, rule2, '2026-08-05', '2026-11-10');
      db.exec("INSERT INTO memory_fts(memory_fts) VALUES('rebuild')");
      db.close();

      let seenMemoryIds: string[] = [];
      const mockTransport = async (_url: any, init: any) => {
        const body = JSON.parse(init.body);
        const questions = body.questions || {};
        seenMemoryIds = Object.keys(questions)
          .filter((k) => k.startsWith('q5_memory_'))
          .map((k) => questions[k].instructions?.candidate?.id);
        const answers: Record<string, any> = {};
        for (const [k, q] of Object.entries(questions) as [string, any][]) {
          if (q.type === 'noul') answers[k] = { type: 'noul', noul: 0.91 };
          else if (q.type === 'choice') answers[k] = { type: 'choice', choice: 'none_or_new', confidence: 1, probabilities: { none_or_new: 1 } };
        }
        return new Response(JSON.stringify({
          model: 'jev-1.13.0',
          answers,
          usage: { input_tokens: 120, output_tokens: 40 },
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      };

      const nav = new JevNavigator(proj, { skipLoadedMemories: true, enableSkills: false, enableSubsystems: false }, home, mockTransport as any);
      const decision = await nav.evaluatePrompt('使用 gemini-3.8-flash 进行音频转写', [], undefined, {
        loadedMemoryRules: new Set([normalizeMemoryRule(rule1)]),
      });

      expect(decision).toBeDefined();
      expect(seenMemoryIds).toEqual(['hermes_102']);
      expect(decision?.activatedMemoryGuards?.map((m) => m.id)).toEqual(['hermes_102']);
      expect(decision?.memoryRetrieval?.skippedLoaded).toBe(1);

      const logDir = path.join(home, '.pi', 'agent', 'jev-sessions');
      const files = fs.readdirSync(logDir, { recursive: true }).filter((f) => String(f).endsWith('.jsonl')) as string[];
      const rec = JSON.parse(fs.readFileSync(path.join(logDir, files[0]), 'utf8').trim().split('\n').pop()!);
      expect(rec.memories_skipped_loaded).toBe(1);

      const navNoSkip = new JevNavigator(proj, { skipLoadedMemories: false, enableSkills: false, enableSubsystems: false }, home, mockTransport as any);
      const decision2 = await navNoSkip.evaluatePrompt('使用 gemini-3.8-flash 进行音频转写', [], undefined, {
        loadedMemoryRules: new Set([normalizeMemoryRule(rule1)]),
      });
      expect(decision2).toBeDefined();
      expect(seenMemoryIds.sort()).toEqual(['hermes_101', 'hermes_102']);

      fs.rmSync(home, { recursive: true, force: true });
      fs.rmSync(proj, { recursive: true, force: true });
    });
  });

  describe('inline skill stripping, codemode array/bash skill reads, enableTargetFiles, and root subsystem cleanup', () => {
    it('strips inline <skill> bodies on routing/recall copies while marking skill loaded and keeping raw telemetry prompt', async () => {
      const home = tempDir();
      const proj = tempDir();
      fs.mkdirSync(path.join(home, '.pi', 'agent', 'secrets'), { recursive: true });
      fs.writeFileSync(path.join(home, '.pi', 'agent', 'secrets', 'jev.key'), 'test-key', { mode: 0o600 });
      fs.mkdirSync(path.join(proj, 'src'), { recursive: true });
      fs.writeFileSync(path.join(proj, 'src', 'handler.go'), 'package src\nfunc HandleRequest() {}\n');
      fs.writeFileSync(path.join(proj, 'main.go'), 'package main\nfunc MainEntry() {}\n');

      const skillA = path.join(home, '.agents', 'skills', 'local-cpa', 'SKILL.md');
      const skillB = path.join(home, '.agents', 'skills', 'kr-deploy', 'SKILL.md');
      fs.mkdirSync(path.dirname(skillA), { recursive: true });
      fs.mkdirSync(path.dirname(skillB), { recursive: true });
      fs.writeFileSync(skillA, '---\nname: local-cpa\ndescription: Local CPA\n---\n# Body A\n');
      fs.writeFileSync(skillB, '---\nname: kr-deploy\ndescription: KR deploy\n---\n# Body B\n');

      let capturedBody: any;
      const mockTransport = async (_url: any, init: any) => {
        capturedBody = JSON.parse(init.body);
        const questions = capturedBody.questions || {};
        const answers: Record<string, any> = {};
        for (const [k, q] of Object.entries(questions) as [string, any][]) {
          if (k === 'q1_target_subsystem') {
            // Both "." (dir_0) and "src" (dir_1) above secondary threshold -> "." should be pruned in favor of "src"
            answers[k] = {
              type: 'choice',
              choice: 'dir_0',
              confidence: 0.55,
              probabilities: { dir_0: 0.55, dir_1: 0.35, none_or_new: 0.10 },
            };
          } else if (q.type === 'choice') {
            answers[k] = { type: 'choice', choice: 'none_or_new', confidence: 1, probabilities: { none_or_new: 1 } };
          } else if (q.type === 'noul') {
            answers[k] = { type: 'noul', noul: 0.2 };
          }
        }
        return new Response(JSON.stringify({
          model: 'clef-flash',
          answers,
          usage: { input_tokens: 200, output_tokens: 0 },
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      };

      const nav = new JevNavigator(proj, { enableTargetFiles: false, enableMemories: false }, home, mockTransport as any);
      const rawPrompt = `<skill name="local-cpa" location="${skillA}">\n${'LONG_INTERNAL_SKILL_DOC '.repeat(300)}\n</skill>\n检查网关健康状态`;
      const decision = await nav.evaluatePrompt(rawPrompt, [], { sessionId: 'sess-inline' }, {
        skills: [
          { name: 'local-cpa', description: 'Local CPA', path: skillA },
          { name: 'kr-deploy', description: 'KR deploy', path: skillB },
        ],
      });

      expect(decision).toBeDefined();
      // 1. state.user_task stripped huge skill body
      expect(capturedBody.state.user_task).toBe('[Invoked skill: local-cpa]\n检查网关健康状态');
      expect(capturedBody.state.user_task).not.toContain('LONG_INTERNAL_SKILL_DOC');
      // 2. enableTargetFiles: false omitted q1_target_files while keeping q1_target_subsystem and codebase_trie_map
      expect(capturedBody.questions.q1_target_subsystem).toBeDefined();
      expect(capturedBody.questions.q1_target_files).toBeUndefined();
      expect(capturedBody.state.codebase_trie_map).toContain('HandleRequest');
      // 3. Inline <skill> automatically excluded local-cpa from candidate questions
      const skillNamesSent = Object.keys(capturedBody.questions)
        .filter((k) => k.startsWith('q2_skill_'))
        .map((k) => capturedBody.questions[k].instructions.candidate.name);
      expect(skillNamesSent).toEqual(['kr-deploy']);
      // 4. Redundant "." dropped when specific subdirectory "src" also matched
      expect(decision?.targetSubsystems).toEqual(['src']);
      // 5. Telemetry logs decision_ts matching decision.decisionTs and preserves original prompt
      const logDir = path.join(home, '.pi', 'agent', 'jev-sessions');
      const files = fs.readdirSync(logDir, { recursive: true }).filter((f) => String(f).endsWith('.jsonl')) as string[];
      const rec = JSON.parse(fs.readFileSync(path.join(logDir, files[0]), 'utf8').trim().split('\n').pop()!);
      expect(rec.decision_ts).toBe(decision?.decisionTs);
      expect(rec.skills_skipped_loaded).toBe(1);

      // 6. Codemode array/variable & bash cat SKILL.md read detection
      const branch = [
        {
          type: 'message',
          message: {
            role: 'assistant',
            content: [
              {
                type: 'toolCall',
                id: 'cm_arr',
                name: 'codemode',
                arguments: {
                  code: `const paths = [${JSON.stringify(skillA)}]; await Promise.all(paths.map(path => tools.read({ path })));`,
                },
              },
              {
                type: 'toolCall',
                id: 'bash_cat',
                name: 'bash',
                arguments: { command: `cat ${JSON.stringify(skillB)}` },
              },
              {
                type: 'toolCall',
                id: 'bash_ls_ignore',
                name: 'bash',
                arguments: { command: `ls -la /fake/ls-only/SKILL.md` },
              },
              {
                type: 'toolCall',
                id: 'cm_mixed_ignore',
                name: 'codemode',
                arguments: {
                  code: `await tools.read({ path: "src/handler.go" }); await tools.write({ path: "/fake/written/SKILL.md", content: "x" });`,
                },
              },
            ],
          },
        },
        { type: 'message', message: { role: 'toolResult', toolCallId: 'cm_arr', isError: false, content: 'ok' } },
        { type: 'message', message: { role: 'toolResult', toolCallId: 'bash_cat', isError: false, content: 'ok' } },
        { type: 'message', message: { role: 'toolResult', toolCallId: 'bash_ls_ignore', isError: false, content: 'ok' } },
        { type: 'message', message: { role: 'toolResult', toolCallId: 'cm_mixed_ignore', isError: false, content: 'ok' } },
      ];
      const loaded = collectLoadedSkillPaths(branch, proj, home);
      expect(loaded.has(normalizeSkillPath(skillA, proj, home))).toBe(true);
      expect(loaded.has(normalizeSkillPath(skillB, proj, home))).toBe(true);
      expect(loaded.size).toBe(2);

      fs.rmSync(home, { recursive: true, force: true });
      fs.rmSync(proj, { recursive: true, force: true });
    });
  });
});
