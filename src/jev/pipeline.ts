import type {
  DispatchDecision, JevNavigatorConfig, SkillSummary, MemoryGuard, JevAnswer,
} from '../types.js';
import { JevClient } from './client.js';
import { JevPrompter, SKILL_EVALUATION_POLICY, selectTargetSubsystemKeys, selectTargetFileEntries } from './prompter.js';
import {
  assertRequestCapacity, estimateRequestTokens, estimateRequestCapacity, fitsRequest,
  partitionCatalog, partitionOverview, type RoutingRequest,
} from './capacity.js';

export interface PipelineInputs {
  userPrompt: string;
  dsl: string;
  estimatedTokens: number;
  skills: SkillSummary[];
  memories: MemoryGuard[];
  safetyRules: string[];
}

interface TrackResult {
  answers: Record<string, JevAnswer>;
  tokens: number;
  requests: number;
}
type Dispatch = (request: RoutingRequest) => Promise<TrackResult>;

interface OverviewBatchResult {
  result: TrackResult;
  dirOptionCount: number;
  fileOptionCount: number;
}

/** Merge independently evaluated overview coverage; never compare batch-local skill confidence. */
function mergeOverview(batches: OverviewBatchResult[]): TrackResult {
  // Single-batch overview (e.g. parallel mode without partitioning): preserve raw probabilities
  // and none_or_new verbatim so parseAnswers gates against the true distribution.
  if (batches.length === 1) return batches[0].result;
  const answers: Record<string, JevAnswer> = {};
  const directories = new Set<string>();
  const files = new Map<string, number>();
  let confidence = 0;
  let fileConfidence = 0;
  for (const { result, dirOptionCount, fileOptionCount } of batches) {
    for (const [id, answer] of Object.entries(result.answers)) {
      if (id === 'q1_target_subsystem' && answer.type === 'choice') {
        const optionCount = dirOptionCount || Object.keys(answer.probabilities ?? {}).length;
        const selected = selectTargetSubsystemKeys(answer, optionCount);
        for (const key of selected) directories.add(key);
        if (selected.length > 0) confidence = Math.max(confidence, answer.confidence);
      } else if (id === 'q1_target_files' && answer.type === 'choice') {
        const optionCount = fileOptionCount || Object.keys(answer.probabilities ?? {}).length;
        const selected = selectTargetFileEntries(answer, optionCount);
        for (const [key, probability] of selected) {
          files.set(key, Math.max(files.get(key) ?? 0, probability));
        }
        if (selected.length > 0) fileConfidence = Math.max(fileConfidence, answer.confidence);
      } else if (answer.type !== 'score' || answers[id]?.type !== 'score' || answer.score > answers[id].score) {
        answers[id] = answer;
      }
    }
  }
  if (batches.some(({ result }) => result.answers.q1_target_subsystem)) {
    // These are merged coverage flags from per-batch gated winners, not a global probability distribution.
    answers.q1_target_subsystem = {
      type: 'choice',
      choice: directories.values().next().value ?? 'none_or_new',
      confidence: directories.size ? confidence : 1,
      probabilities: directories.size ? Object.fromEntries([...directories].map((key) => [key, 1])) : { none_or_new: 1 },
    };
  }
  if (batches.some(({ result }) => result.answers.q1_target_files)) {
    const sortedFiles = [...files.entries()].sort((a, b) => b[1] - a[1]);
    answers.q1_target_files = {
      type: 'choice',
      choice: sortedFiles[0]?.[0] ?? 'none_or_new',
      confidence: sortedFiles.length ? fileConfidence : 1,
      probabilities: sortedFiles.length ? Object.fromEntries(sortedFiles) : { none_or_new: 1 },
    };
  }
  return { answers, tokens: batches.reduce((n, b) => n + b.result.tokens, 0), requests: batches.length };
}

export class JevDualPipeline {
  constructor(private client: JevClient, private prompter: JevPrompter) {}

  /** Two logical tracks; overflow batches preserve candidates and are explicitly accounted for. */
  public async execute(inputs: PipelineInputs, config: JevNavigatorConfig, signal?: AbortSignal): Promise<DispatchDecision | null> {
    const t0 = Date.now();
    const controller = new AbortController();
    const requestSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
    const budget = Math.min(config.timeoutMs ?? 1500, 10000);
    const deadline = t0 + budget;
    const timer = setTimeout(() => controller.abort(new Error('Jev routing deadline exceeded')), budget);
    // Shared across both tracks and all capacity batches, not four workers per track.
    const requestUsage: NonNullable<DispatchDecision['requestUsage']> = [];
    let active = 0;
    const waiters: Array<() => void> = [];
    const dispatch: Dispatch = async (request) => {
      if (active < 4) active++;
      else await new Promise<void>((resolve) => waiters.push(resolve));
      try {
        requestSignal.throwIfAborted();
        const remaining = deadline - Date.now();
        if (remaining <= 0) throw new Error('Jev routing deadline exceeded');
        assertRequestCapacity(request, this.client.getModel(), this.client.getCapacityLimits(config));
        const estimate = estimateRequestCapacity(request, this.client.getModel());
        const result = await this.client.evaluate(request, remaining, requestSignal, this.client.getCapacityLimits(config));
        requestUsage.push({ ...estimate, model: result.response.model,
          track: request.state.codebase_trie_map ? 'overview' : 'catalog',
          inputTokens: result.response.usage.input_tokens, outputTokens: result.response.usage.output_tokens,
          latencyMs: result.latencyMs });
        return { answers: result.response.answers, tokens: result.response.usage.input_tokens, requests: 1 };
      } finally {
        const next = waiters.shift();
        if (next) next(); else active--;
      }
    };
    try {
      requestSignal.throwIfAborted();
      const skills = config.enableSkills !== false ? inputs.skills : [];
      const memories = config.enableMemories !== false ? inputs.memories : [];
      const dsl = config.enableSubsystems !== false ? inputs.dsl : '';
      const { questions, dirCriteriaMap, fileCriteriaMap } = this.prompter.buildQuestions(dsl, skills, inputs.safetyRules, memories, inputs.userPrompt);
      const hasOverview = Object.keys(dirCriteriaMap).length > 0;
      if (!hasOverview) {
        delete questions.q1_target_subsystem;
        delete questions.q1_target_files;
      } else if (config.enableTargetFiles === false) {
        delete questions.q1_target_files;
      }
      const model = this.client.getModel();
      const limits = this.client.getCapacityLimits(config);
      const unified: RoutingRequest = {
        state: { user_task: inputs.userPrompt, ...(hasOverview ? { codebase_trie_map: dsl } : {}),
          ...(skills.length ? { skill_policy: SKILL_EVALUATION_POLICY } : {}) }, questions,
      };
      const estimatedPayloadTokens = estimateRequestTokens(unified, model);
      const hasCatalog = skills.length > 0 || memories.length > 0 || inputs.safetyRules.length > 0;
      const mode = config.executionMode ?? 'auto';
      const parallel = hasOverview && hasCatalog && (mode === 'parallel' ||
        (mode === 'auto' && !fitsRequest(unified, model, limits)));
      let overview: TrackResult | undefined;
      let catalog: TrackResult | undefined;
      let combined: TrackResult | undefined;
      let estimatedTrackTokens: DispatchDecision['estimatedTrackTokens'];
      if (parallel) {
        const a: RoutingRequest = {
          state: { user_task: inputs.userPrompt, codebase_trie_map: dsl },
          questions: {
            q1_target_subsystem: questions.q1_target_subsystem,
            ...(questions.q1_target_files ? { q1_target_files: questions.q1_target_files } : {}),
          },
        };
        const b: RoutingRequest = {
          state: { user_task: inputs.userPrompt, ...(skills.length ? { skill_policy: SKILL_EVALUATION_POLICY } : {}) },
          questions: Object.fromEntries(Object.entries(questions).filter(([id]) => id !== 'q1_target_subsystem' && id !== 'q1_target_files')),
        };
        const aBatches = partitionOverview(a, model, limits);
        const bBatches = partitionCatalog(b, model, limits); // preflight both tracks before dispatching either
        estimatedTrackTokens = { overview: estimateRequestTokens(a, model), catalog: estimateRequestTokens(b, model) };
        [overview, catalog] = await Promise.all([
          this.evaluateOverview(aBatches, dispatch), this.evaluateCatalog(bBatches, dispatch),
        ]);
      } else if (fitsRequest(unified, model, limits)) {
        combined = await dispatch(unified);
        estimatedTrackTokens = { unified: estimatedPayloadTokens };
      } else {
        if (hasOverview && hasCatalog) throw new Error('Forced Unified request exceeds capacity; use auto or parallel');
        estimatedTrackTokens = { unified: estimatedPayloadTokens };
        combined = hasOverview
          ? await this.evaluateOverview(partitionOverview(unified, model, limits), dispatch)
          : await this.evaluateCatalog(partitionCatalog(unified, model, limits), dispatch);
      }
      const tokens = combined?.tokens ?? overview!.tokens + catalog!.tokens;
      const decision = this.prompter.parseAnswers(
        combined?.answers ?? { ...overview!.answers, ...catalog!.answers }, skills, dirCriteriaMap,
        Date.now() - t0, tokens, memories, inputs.safetyRules, config.maxInjectedMemoryGuards ?? 3, config.maxInjectedSkills ?? 3,
        config.skillApplicabilityThreshold, config.memoryApplicabilityThreshold, fileCriteriaMap,
      );
      decision.requestUsage = requestUsage.map(usage => ({ ...usage, track: parallel ? usage.track : 'unified' }));
      decision.estimatedCapacity = estimateRequestCapacity(unified, model);
      decision.pipelineMode = parallel ? 'parallel' : 'unified';
      decision.estimatedPayloadTokens = estimatedPayloadTokens;
      decision.estimatedTrackTokens = estimatedTrackTokens;
      decision.tokenBreakdown = parallel ? {
        overviewTokens: overview!.tokens, catalogTokens: catalog!.tokens, totalTokens: tokens,
        overviewRequests: overview!.requests, catalogRequests: catalog!.requests,
        totalRequests: overview!.requests + catalog!.requests,
      } : { totalTokens: tokens, totalRequests: combined!.requests };
      return decision;
    } catch (error) {
      return { bypassed: true, bypassReason: error instanceof Error ? error.message : 'Jev evaluation failed',
        latencyMs: Date.now() - t0, requestUsage: [...requestUsage] };
    } finally {
      clearTimeout(timer);
      controller.abort(); // cancel siblings and queued work on any failure
    }
  }

  private async evaluateOverview(requests: RoutingRequest[], dispatch: Dispatch): Promise<TrackResult> {
    const batches = await Promise.all(requests.map(async (request) => ({
      result: await dispatch(request),
      dirOptionCount: request.questions.q1_target_subsystem?.type === 'choice'
        ? Object.keys(request.questions.q1_target_subsystem.criteria).length : 0,
      fileOptionCount: request.questions.q1_target_files?.type === 'choice'
        ? Object.keys(request.questions.q1_target_files.criteria).length : 0,
    })));
    return mergeOverview(batches);
  }

  private async evaluateCatalog(batches: RoutingRequest[], dispatch: Dispatch): Promise<TrackResult> {
    const results = await Promise.all(batches.map(dispatch));
    const answers: Record<string, JevAnswer> = {};
    const rules = new Set<string>();
    for (const result of results) {
      for (const [id, answer] of Object.entries(result.answers)) {
        if (id === 'q3_safety_guard' && answer.type === 'choice') {
          if (answer.choice !== 'standard_safe') rules.add(answer.choice);
          for (const [key, probability] of Object.entries(answer.probabilities ?? {})) {
            if (key !== 'standard_safe' && probability >= 0.3) rules.add(key);
          }
        } else {
          if (answers[id]) throw new Error('Duplicate independent catalog answer');
          answers[id] = answer;
        }
      }
    }
    if (results.some(r => r.answers.q3_safety_guard)) answers.q3_safety_guard = {
      type: 'choice', choice: rules.values().next().value ?? 'standard_safe', confidence: 1,
      probabilities: Object.fromEntries([...rules].map(key => [key, 1])),
    };
    return { answers, tokens: results.reduce((sum, r) => sum + r.tokens, 0), requests: results.length };
  }
}
