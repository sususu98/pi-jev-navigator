/**
 * Core type definitions for pi-jev-navigator
 */

/** API descriptions may carry structured JSON with directly referenced fields. */
export type JevDescription = string | number | boolean | null
  | JevDescription[] | { [key: string]: JevDescription };

export interface JevChoiceQuestion {
  type: 'choice';
  instructions: string;
  criteria: Record<string, string>;
}

export interface JevScoreQuestion {
  type: 'score';
  instructions: string;
  criteria: string[];
}

export interface JevNoulQuestion {
  type: 'noul';
  instructions: JevDescription;
  criteria?: { true: JevDescription; false: JevDescription };
}

export type JevQuestion = JevChoiceQuestion | JevScoreQuestion | JevNoulQuestion;

export interface JevState {
  user_task: string;
  codebase_trie_map?: string;
  /** Constant independent Skill applicability rubric, shared once per request. */
  skill_policy?: string;
  skills_catalog?: string[];
  memory_guards?: string[];
  safety_rules?: string[];
  context_metadata?: Record<string, unknown>;
}

export interface JevSystemOneRequest {
  model: string;
  state: JevState;
  questions: Record<string, JevQuestion>;
}

export interface JevChoiceAnswer {
  type: 'choice';
  choice: string;
  confidence: number;
  probabilities: Record<string, number>;
}

export interface JevScoreAnswer {
  type: 'score';
  score: number;
  confidence: number;
  probabilities?: Record<string, number>;
}

export interface JevNoulAnswer {
  type: 'noul';
  noul: number;
}

export type JevAnswer = JevChoiceAnswer | JevScoreAnswer | JevNoulAnswer;

export interface JevSystemOneResponse {
  model: string;
  answers: Record<string, JevAnswer>;
  usage: {
    input_tokens: number;
    output_tokens: number;
  };
}

export interface CodeGraphExportOptions {
  rootDir: string;
  excludeTests?: boolean;
  maxSymbolsPerFile?: number;
  ignoreDirs?: string[];
  maxFiles?: number;
  maxDepth?: number;
}

export interface SkillSummary {
  name: string;
  description: string;
  path: string;
}

export interface MemoryGuard {
  id: string;
  category: 'correction' | 'preference' | 'failure' | 'convention' | 'tool-quirk' | 'insight' | 'memory';
  title: string;
  summary: string;
  rule: string;
  project?: string;
  sourceTarget?: 'memory' | 'user' | 'failure' | 'project';
}

export type ExecutionMode = 'auto' | 'parallel' | 'unified';

export interface MemoryRetrievalStats {
  source: 'hermes-sqlite';
  status: 'ready' | 'empty' | 'disabled' | 'unavailable' | 'unsupported' | 'cancelled';
  eligible: number; retrieved: number; candidates: number; selected: number;
  skippedLoaded?: number;
  latencyMs: number; estimatedTokens: number; queries: number; budgetLimited: boolean;
  /** Ordered manifest: q5_memory_<index> maps to this stable Hermes ID. */
  candidateIds?: string[];
  /** Hermes-eligible scope versus the optional target-filtered search pool. */
  project?: string | null;
  targets?: Array<'memory' | 'user' | 'failure' | 'project'>;
  searchable?: number;
  /** Vector recall channel; present whenever a vector search was attempted. */
  vector?: {
    status: 'ready' | 'timeout' | 'error' | 'model_mismatch' | 'unavailable' | 'disabled' | 'busy';
    latencyMs: number;
    /** In-scope vector hits that passed the scope/existence filter. */
    hits: number;
    /** Final candidates that originated from the vector ranking. */
    fused: number;
    /** Final Jev-selected memory guards that originated from the vector ranking. */
    selected?: number;
  };
}

export interface DispatchDecision {
  memoryRetrieval?: MemoryRetrievalStats;
  targetSubsystems?: string[];
  targetFiles?: string[];
  activatedSkills?: SkillSummary[];
  activatedSkill?: string;
  activatedSkillPath?: string;
  activatedMemoryGuard?: MemoryGuard | null;
  activatedMemoryGuards?: MemoryGuard[];
  safetyRules?: string[];
  confidence?: number;
  rawAnswers?: Record<string, JevAnswer>;
  latencyMs?: number;
  inputTokens?: number;
  tokenBreakdown?: {
    codeTokens?: number;
    memoryTokens?: number;
    overviewTokens?: number;
    catalogTokens?: number;
    overviewRequests?: number;
    catalogRequests?: number;
    totalTokens?: number;
    totalRequests?: number;
  };
  /** Per-request calibration manifest; never includes credentials or candidate bodies. */
  requestUsage?: Array<{
    track: 'overview' | 'catalog' | 'unified'; model: string;
    inputTokens: number; outputTokens: number; latencyMs: number;
    totalTokens: number; windowTokens: number; stateTokens: number; longestQuestionTokens: number;
    wireBytes: number; questionCount: number;
  }>;
  estimatedCapacity?: {
    totalTokens: number; windowTokens: number; stateTokens: number; longestQuestionTokens: number;
    wireBytes: number; questionCount: number;
  };
  estimatedPayloadTokens?: number;
  estimatedTrackTokens?: { unified?: number; overview?: number; catalog?: number };
  pipelineMode?: ExecutionMode;
  bypassed?: boolean;
  bypassReason?: string;
  skillCandidates?: number;
  skillScores?: Array<{ name: string; p: number }>;
  timing?: { collect_ms: number; vector_ms: number; jev_ms: number; total_ms: number };
  decisionTs?: number;
}

export interface JevNavigatorConfig {
  apiKey?: string;
  keyFilePath?: string;
  /** Exact System One API URL; global configuration only. */
  endpoint?: string;
  /** API root URL (e.g. https://api.typesafe.ai/v1); global configuration only. */
  baseUrl?: string;
  model?: string;
  /** Custom HTTP headers; trusted global configuration only. Values are always redacted. */
  headers?: Record<string, string>;
  /** Maximum total state + question tokens per request (default 64000). */
  perRequestContext?: number;
  /** Maximum state + longest question tokens (default 32000). */
  perQuestionContext?: number;
  /** Planning headroom multiplier, finite in (0, 1] (default 0.875). */
  contextSafetyFactor?: number;
  /** Maximum options per choice question (default 255; e.g. 2048 for self-hosted clef-flash). */
  maxChoiceOptions?: number;
  enableTailInjection?: boolean;
  enableSubsystems?: boolean;
  /** Whether to include per-file choice routing alongside subsystem directory routing (default true). */
  enableTargetFiles?: boolean;
  enableSkills?: boolean;
  enableMemories?: boolean;
  executionMode?: ExecutionMode;
  timeoutMs?: number;
  /** End-to-end routing deadline in milliseconds (local collection + vector + Jev), clamped to 15000ms. */
  routingBudgetMs?: number;
  /** Whether to skip recommending skills already read in the active context (default true). */
  skipLoadedSkills?: boolean;
  /** Whether to skip memory guards already injected or written in the active context (default true). */
  skipLoadedMemories?: boolean;
  /** @deprecated Use memoryCandidateLimit for retrieval and maxInjectedMemoryGuards for output. */
  maxMemoryGuards?: number;
  /** Maximum Jev-selected constraints appended to the user prompt. */
  maxInjectedMemoryGuards?: number;
  /** Maximum independently applicable SOP skills in tail guidance (default 3). */
  maxInjectedSkills?: number;
  /** Minimum Noul applicability signal for SOP output; (0.5, 1], default 0.75. */
  skillApplicabilityThreshold?: number;
  /** Minimum Noul applicability signal for memory output; (0.5, 1], default 0.75. */
  memoryApplicabilityThreshold?: number;
  /** Maximum locally retrieved memory candidates sent to Jev (default 64). */
  memoryCandidateLimit?: number;
  /** Serialized independent Noul memory-question budget, estimated tokens (default 8000). */
  memoryCandidateTokens?: number;
  /** Whether Hermes recall may use the LanceDB vector index (default true; needs embeddingEndpoint). */
  enableVectorRecall?: boolean;
  /** OpenAI-compatible embeddings URL or local DigUp helper ('digup' or path to digup binary); global config only. */
  embeddingEndpoint?: string;
  /** Path to the embedding API key file for HTTP endpoints; global config only (default '~/.pi/agent/secrets/embedding.key'). */
  embeddingKeyFile?: string;
  /** Embedding model that must be returned verbatim by the endpoint (default 'unsloth/embeddinggemma-2-GGUF' for HTTP, 'google/embeddinggemma-2' for DigUp). */
  embeddingModel?: string;
  /** Expected embedding vector dimensions (default 768). */
  embeddingDims?: number;
  /** Per-request embedding timeout, clamped to 3000ms (default 300). */
  embeddingTimeoutMs?: number;
  /** Vector recall candidates fused with lexical results, clamped to 128 (default 40). */
  vectorCandidateLimit?: number;
  cacheTtlDays?: number;
  logDecisions?: boolean;
  ignoreDirs?: string[];
  maxFilesIndexed?: number;
  maxScanDepth?: number;
  projects?: Record<string, Partial<Omit<JevNavigatorConfig, 'projects'>>> | Array<Partial<Omit<JevNavigatorConfig, 'projects'>> & { path: string }>;
}
