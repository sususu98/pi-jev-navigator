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
import type { DispatchDecision, JevNavigatorConfig, SkillSummary } from '../src/types.ts';

function tempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'jev-eff-test-'));
}

describe('effectiveness improvements: caps, budgets, skill dedup, and outcome telemetry', () => {
  it('preserves default config values while raising caps', () => {
    expect(DEFAULT_CONFIG.timeoutMs).toBe(1500);
    expect(DEFAULT_CONFIG.embeddingTimeoutMs).toBe(300);
    expect(DEFAULT_CONFIG.skipLoadedSkills).toBe(true);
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
});
