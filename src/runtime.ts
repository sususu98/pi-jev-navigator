import * as path from 'node:path';
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import type { JevNavigator } from './index.js';
import type { DispatchDecision, SkillSummary } from './types.js';
import { TailInjector } from './injector/tail-injector.js';
import { VECTOR_SYNC_INTERVAL_MS } from './index.js';
import { formatRoutingStats, formatMemoryRetrieval } from './jev/stats.js';
import { NavigationTailLedger, navigationMessageKey, type CurrentTail } from './injector/tail-ledger.js';
import { SessionSkillPolicy } from './injector/skill-policy.js';
import { collectBranchFileSignals, collectTaskContext } from './memory/task-context.js';
import { collectLoadedSkillPaths, computeSkillOutcome, extractInlineSkillPaths, normalizeSkillPath } from './skills/loaded-skills.js';
import { collectLoadedMemoryRules } from './memory/loaded-memories.js';

/** Request-local transformations only; never rewrite provider payloads or persisted transcripts. */
export function registerRuntimeHooks(pi: ExtensionAPI, getNavigator: (cwd: string) => JevNavigator): void {
  try {
    pi.registerFlag?.('no-jev', {
      description: 'Disable Jev System One context routing and tail injection for this run',
      type: 'boolean',
    });
  } catch {
    // Ignore if flag API not available or already registered
  }

  const isJevDisabled = (ctx: ExtensionContext): boolean => {
    if (
      process.env.JEV_DISABLE === '1' ||
      process.env.PI_NO_JEV === '1' ||
      process.env.DISABLE_JEV === '1'
    ) {
      return true;
    }
    try {
      if ((ctx as any).flags?.['no-jev'] || (pi as any).getFlag?.('no-jev')) {
        return true;
      }
    } catch {
      // Ignore
    }
    return false;
  };

  type Run = {
    decision?: DispatchDecision;
    guidance?: string;
    userKey?: string;
    userEntryId?: string;
    userOccurrence?: number;
    guidanceDisplayed?: boolean;
    telemetry?: string;
    promise?: Promise<void>;
    decisionTs?: number;
    prompt?: string;
    sessionId?: string | null;
    sessionFile?: string | null;
  };
  const runs = new Map<string, Run>();
  type SteeringItem = { text: string; promise: Promise<Run | undefined> };
  const steeringRuns = new Map<string, SteeringItem[]>();
  const injectedSteeringRuns = new Map<string, Run[]>();
  const sessionHostSkills = new Map<string, SkillSummary[] | undefined>();
  const ledger = new NavigationTailLedger(pi);
  const skillPolicy = new SessionSkillPolicy(pi);
  const keyFor = (ctx: ExtensionContext) => JSON.stringify([
    path.resolve(ctx.cwd), ctx.sessionManager?.getSessionId?.() ?? ctx.sessionManager?.getSessionFile?.() ?? '',
  ]);

  pi.on('session_start', async (_event, ctx) => {
    runs.delete(keyFor(ctx));
    steeringRuns.delete(keyFor(ctx));
    sessionHostSkills.delete(keyFor(ctx));
    ledger.clearFallback(keyFor(ctx));
    try {
      const nav = getNavigator(ctx.cwd);
      if (ctx.hasUI) {
        if (isJevDisabled(ctx)) {
          ctx.ui.setStatus('jev', '⏸️ Jev Disabled (Flag/Env)');
        } else {
          ctx.ui.setStatus('jev', nav.hasApiKey() ? '⚡ Jev Active' : '⚠️ Jev (No API Key)');
        }
        for (const diagnostic of nav.getConfigStore().getDiagnostics()) ctx.ui.notify(diagnostic, 'warning');
      }
      // Background incremental vector-index sync; never on the hot retrieval path.
      if (!isJevDisabled(ctx)) nav.syncVectorIndex?.();
    } catch {
      // Missing/unreadable local state must not prevent the main agent from starting.
    }
  });

  pi.on('input', async (event, ctx) => {
    // Intercept prompts submitted while the model/tools are running (steering or follow-up).
    // Idle prompts proceed through before_agent_start.
    if (!event.streamingBehavior) return;
    if (!event.text || event.text.startsWith('/') || isJevDisabled(ctx)) return;
    const key = keyFor(ctx);
    const nav = getNavigator(ctx.cwd);
    const config = nav.getConfig();
    if (!nav.hasApiKey() || config.enableTailInjection === false || ctx.signal?.aborted) return;

    const sessionFile = ctx.sessionManager?.getSessionFile?.();
    const sessionId = ctx.sessionManager?.getSessionId?.();
    const branch = ctx.sessionManager?.getBranch?.() ?? [];
    const loadedSkillPaths = collectLoadedSkillPaths(branch, ctx.cwd);
    for (const rawPath of extractInlineSkillPaths(event.text)) {
      loadedSkillPaths.add(normalizeSkillPath(rawPath, ctx.cwd));
    }
    const loadedMemoryRules = collectLoadedMemoryRules(branch);
    const recentContext = collectTaskContext(branch);
    const branchFiles = collectBranchFileSignals(branch, ctx.cwd);

    const cachedSkills = sessionHostSkills.get(key);
    const promise = (async (): Promise<Run | undefined> => {
      try {
        const decision = await nav.evaluatePrompt(event.text, [], {
          sessionFile,
          sessionId,
        }, { ...(cachedSkills !== undefined ? { skills: cachedSkills } : {}), signal: ctx.signal, recentContext, loadedSkillPaths, loadedMemoryRules, branchFiles });
        if (!decision || decision.bypassed) return undefined;
        const guidance = new TailInjector().formatTailGuidance(decision);
        const stats = [formatRoutingStats(decision)];
        if (decision.memoryRetrieval) stats.push(formatMemoryRetrieval(decision.memoryRetrieval));
        const telemetry = `Jev Telemetry: ${stats.join('\n')}`;
        return {
          decision, guidance, telemetry,
          decisionTs: decision.decisionTs ?? Date.now(),
          prompt: event.text,
          sessionId: sessionId ?? null,
          sessionFile: sessionFile ?? null,
        };
      } catch {
        return undefined;
      }
    })();

    let queue = steeringRuns.get(key);
    if (!queue) {
      queue = [];
      steeringRuns.set(key, queue);
    }
    queue.push({ text: event.text, promise });
  });

  pi.on('before_agent_start', async (event, ctx) => {
    const key = keyFor(ctx);
    const run: Run = {};
    runs.set(key, run); // invalidate any pending result from an earlier prompt in this session
    let workingMessage = false;
    // Capture routing metadata before applying the session's fixed catalog policy.
    const hostSkills = event.systemPromptOptions?.skills;
    try {
      const omitCatalog = skillPolicy.resolve(ctx, key, () => {
        try { return !isJevDisabled(ctx) && getNavigator(ctx.cwd).getConfig().enableSkills !== false; }
        catch { return false; } // A broken config must not later flip the session policy.
      });
      if (omitCatalog && event.systemPromptOptions) event.systemPromptOptions.skills = [];
      if (!event.prompt || event.prompt.startsWith('/') || isJevDisabled(ctx)) return;
      const nav = getNavigator(ctx.cwd);
      const config = nav.getConfig();
      if (!nav.hasApiKey() || config.enableTailInjection === false || ctx.signal?.aborted) return;
      if (ctx.hasUI) {
        ctx.ui.setWorkingMessage('⚡ Jev System One routing...');
        workingMessage = true;
      }
      // Pi's canonical catalog includes package/custom paths and excludes disabled resources.
      const skills = hostSkills?.filter((skill) => !skill.disableModelInvocation)
        .map((skill) => ({ name: skill.name, description: skill.description, path: skill.filePath }));
      if (skills !== undefined) sessionHostSkills.set(key, skills);
      const sessionFile = ctx.sessionManager?.getSessionFile?.();
      const sessionId = ctx.sessionManager?.getSessionId?.();
      const branch = ctx.sessionManager?.getBranch?.() ?? [];
      const loadedSkillPaths = collectLoadedSkillPaths(branch, ctx.cwd);
      for (const rawPath of extractInlineSkillPaths(event.prompt)) {
        loadedSkillPaths.add(normalizeSkillPath(rawPath, ctx.cwd));
      }
      const loadedMemoryRules = collectLoadedMemoryRules(branch);
      const recentContext = collectTaskContext(branch);
      const branchFiles = collectBranchFileSignals(branch, ctx.cwd);

      run.decisionTs = Date.now();
      run.prompt = event.prompt;
      run.sessionId = sessionId ?? null;
      run.sessionFile = sessionFile ?? null;

      run.promise = (async () => {
        try {
          const decision = await nav.evaluatePrompt(event.prompt, [], {
            sessionFile,
            sessionId,
          }, { skills, signal: ctx.signal, recentContext, loadedSkillPaths, loadedMemoryRules, branchFiles });
          if (runs.get(key) !== run || ctx.signal?.aborted || !decision || decision.bypassed) return;
          run.decision = decision;
          run.decisionTs = decision.decisionTs ?? run.decisionTs;
          run.guidance = new TailInjector().formatTailGuidance(decision);

          // Human-only telemetry is never part of the frozen model tail.
          const stats = [formatRoutingStats(decision)];
          if (decision.memoryRetrieval) stats.push(formatMemoryRetrieval(decision.memoryRetrieval));
          run.telemetry = `Jev Telemetry: ${stats.join('\n')}`;
        } catch {
          run.decision = undefined;
          run.guidance = undefined;
        } finally {
          if (workingMessage && runs.get(key) === run) ctx.ui.setWorkingMessage();
        }
      })();
      // Do not return systemPrompt: it would persist a decision-dependent leading prompt.
    } catch {
      run.decision = undefined;
      run.guidance = undefined;
      if (workingMessage && runs.get(key) === run) ctx.ui.setWorkingMessage();
    }
  });

  // Initial user messages are finalized before the first provider request. Bind before
  // a possible steering message can become the newest user in that request clone.
  pi.on('message_end', (event, ctx) => {
    const run = runs.get(keyFor(ctx));
    if (run && run.userKey === undefined && event.message.role === 'user') {
      run.userKey = navigationMessageKey(event.message);
      const branch = ctx.sessionManager?.getBranch?.();
      if (branch) {
        const matches = branch.filter(entry => entry.type === 'message' && entry.message.role === 'user'
          && navigationMessageKey(entry.message) === run.userKey);
        // Native message_end precedes persistence; minimal hosts may emit after it.
        const known = matches.findIndex(entry => entry.type === 'message' && entry.message === event.message);
        run.userOccurrence = known >= 0 ? known : matches.length;
        if (known >= 0) run.userEntryId = matches[known].id;
      }
    }
  });

  pi.on('context_with_system', async (event, ctx) => {
    // Even cancellation/idle warming must keep the historical wire prefix unchanged.
    const key = keyFor(ctx);
    let run = runs.get(key);
    if (run?.promise) {
      await run.promise;
      run = runs.get(key);
    }
    let latestIndex = -1;
    for (let i = event.messages.length - 1; i >= 0; i--) {
      if (event.messages[i].role === 'user') { latestIndex = i; break; }
    }
    const currentTails: CurrentTail[] = [];
    if (run && latestIndex >= 0 && !ctx.signal?.aborted) {
      if (run.userKey === undefined) run.userKey = navigationMessageKey(event.messages[latestIndex]);
      // Bind the initial prompt even when steering arrives before the first request.
      // Never attach its guidance to the newest (different) user message.
      const matchingIndices = event.messages.flatMap((message, index) => message.role === 'user'
        && navigationMessageKey(message) === run.userKey ? [index] : []);
      const index = run.userOccurrence === undefined
        ? matchingIndices.at(-1) : matchingIndices[run.userOccurrence];
      if (index !== undefined) currentTails.push({
        index, guidance: run.guidance ?? '', userEntryId: run.userEntryId,
        bind: id => { run.userEntryId = id; },
      });
    }

    const steeringList = steeringRuns.get(key);
    const activeSteeringRuns: Array<{ run: Run; index: number }> = [];
    if (steeringList && steeringList.length > 0 && !ctx.signal?.aborted) {
      for (let i = 0; i < event.messages.length; i++) {
        const msg = event.messages[i];
        if (msg.role !== 'user') continue;
        if (run && navigationMessageKey(msg) === run.userKey) continue;
        const msgText = typeof msg.content === 'string' ? msg.content
          : Array.isArray(msg.content)
            ? msg.content.filter(p => p.type === 'text').map(p => (p as any).text).join('') : '';
        const matchIdx = steeringList.findIndex(s => s.text === msgText || (msgText && msgText.startsWith(s.text)));
        if (matchIdx >= 0) {
          const item = steeringList.splice(matchIdx, 1)[0];
          const evaluated = await item.promise;
          if (evaluated?.decision && !evaluated.decision.bypassed) {
            const steeringRun: Run = { ...evaluated, userKey: navigationMessageKey(msg) };
            currentTails.push({
              index: i, guidance: evaluated.guidance ?? '',
              bind: id => { steeringRun.userEntryId = id; },
            });
            activeSteeringRuns.push({ run: steeringRun, index: i });
            let injectedList = injectedSteeringRuns.get(key);
            if (!injectedList) {
              injectedList = [];
              injectedSteeringRuns.set(key, injectedList);
            }
            injectedList.push(steeringRun);
          }
        }
      }
    }

    const messages = ledger.replay(event.messages, ctx, key, currentTails);
    const displayTail = (targetRun: Run, targetIndex: number) => {
      if (!ctx.hasUI || targetRun.guidanceDisplayed) return;
      const original = event.messages[targetIndex];
      const injected = messages[targetIndex];
      let tail = '';
      if (original?.role === 'user' && injected?.role === 'user') {
        if (typeof original.content === 'string' && typeof injected.content === 'string'
          && injected.content.startsWith(original.content)) {
          tail = injected.content.slice(original.content.length);
        } else if (Array.isArray(original.content) && Array.isArray(injected.content)) {
          tail = injected.content.slice(original.content.length)
            .filter(part => part.type === 'text').map(part => (part as any).text).join('');
        }
      }
      if (tail || (targetRun.decision && !targetRun.decision.bypassed)) {
        targetRun.guidanceDisplayed = true;
        const displayBody = tail || "''";
        try { ctx.ui.notify(`${displayBody}\n\n${targetRun.telemetry ?? ''}`, 'info'); }
        catch { /* UI failure must not affect wire history. */ }
      }
    };

    if (run && currentTails.length > 0 && currentTails[0].index !== undefined) {
      displayTail(run, currentTails[0].index);
    }
    for (const item of activeSteeringRuns) {
      displayTail(item.run, item.index);
    }

    const hasAnyGuidance = run?.guidance || activeSteeringRuns.some(s => s.run.guidance);
    if (messages !== event.messages || hasAnyGuidance) return { messages };
  });

  // turn_end fires after every tool batch; agent_end can precede recovery/continuations.
  // Keep guidance for the whole run, including retries, until Pi's final settle boundary.
  pi.on('agent_settled', async (_event, ctx) => {
    const key = keyFor(ctx);
    const run = runs.get(key);
    const nav = getNavigator(ctx.cwd);
    try {
      const branch = ctx.sessionManager?.getBranch?.() ?? [];
      if (run?.decision && !run.decision.bypassed) {
        const recs = run.decision.activatedSkills ?? (run.decision.activatedSkill && run.decision.activatedSkillPath
          ? [{ name: run.decision.activatedSkill, path: run.decision.activatedSkillPath }] : []);
        const outcome = computeSkillOutcome(branch, run.userEntryId, recs, ctx.cwd);
        nav.recordOutcome?.({
          decisionTs: run.decisionTs ?? run.decision.decisionTs ?? Date.now(),
          sessionId: run.sessionId ?? ctx.sessionManager?.getSessionId?.() ?? null,
          sessionFile: run.sessionFile ?? ctx.sessionManager?.getSessionFile?.() ?? null,
          prompt: run.prompt ?? '',
          ...outcome,
        });
      }
      const injectedList = injectedSteeringRuns.get(key);
      if (injectedList && injectedList.length > 0) {
        for (const sRun of injectedList) {
          if (sRun.decision && !sRun.decision.bypassed) {
            const recs = sRun.decision.activatedSkills ?? (sRun.decision.activatedSkill && sRun.decision.activatedSkillPath
              ? [{ name: sRun.decision.activatedSkill, path: sRun.decision.activatedSkillPath }] : []);
            const outcome = computeSkillOutcome(branch, sRun.userEntryId, recs, ctx.cwd);
            nav.recordOutcome?.({
              decisionTs: sRun.decisionTs ?? sRun.decision.decisionTs ?? Date.now(),
              sessionId: sRun.sessionId ?? ctx.sessionManager?.getSessionId?.() ?? null,
              sessionFile: sRun.sessionFile ?? ctx.sessionManager?.getSessionFile?.() ?? null,
              prompt: sRun.prompt ?? '',
              ...outcome,
            });
          }
        }
      }
    } catch {
      // Telemetry must never break a turn or throw
    } finally {
      runs.delete(key);
      steeringRuns.delete(key);
      injectedSteeringRuns.delete(key);
    }
    if (!isJevDisabled(ctx)) {
      try { nav.syncVectorIndex?.({ minIntervalMs: VECTOR_SYNC_INTERVAL_MS }); }
      catch { /* background maintenance only */ }
    }
  });
  pi.on('session_tree', async (_event, ctx) => {
    runs.delete(keyFor(ctx));
    steeringRuns.delete(keyFor(ctx));
    injectedSteeringRuns.delete(keyFor(ctx));
    ledger.clearFallback(keyFor(ctx));
  });
  pi.on('session_shutdown', async (_event, ctx) => {
    runs.delete(keyFor(ctx));
    steeringRuns.delete(keyFor(ctx));
    injectedSteeringRuns.delete(keyFor(ctx));
    sessionHostSkills.delete(keyFor(ctx));
    ledger.clearFallback(keyFor(ctx));
    skillPolicy.clear(keyFor(ctx));
  });
}
