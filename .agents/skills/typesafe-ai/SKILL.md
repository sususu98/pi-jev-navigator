---
name: typesafe-ai
description: Best practices, architecture patterns, and SDK integrations for TypeSafe AI, the Jev flagship model, and System One primitives. Use when building fast, structured, calibrated AI judgments (Choice, Score, Noul), replacing brittle LLM JSON prompting with typed primitives, implementing speculative fan-out, confidence-gated routing, composite scoring, agent navigation and skill selection, or avoiding Jev-specific pitfalls like math, counting, and context rot.
---

# TypeSafe AI (Jev System One) Best Practices

TypeSafe makes AI intelligence usable like programming primitives. Its flagship model **Jev** is the first **System One** model. Unlike generative LLMs (System Two) that produce conversational text, Jev evaluates structured `state` against typed `questions` and returns typed decisions with calibrated probability distributions (~100 ms latency, no text generation, no JSON parsing).

Live documentation index: [https://docs.typesafe.ai/llms.txt](https://docs.typesafe.ai/llms.txt)

---

## Mental Model: AI-Powered Software vs LLM Agents

- **LLM Agent Loop**: An autonomous LLM chooses arbitrary tool calls and loops until completion. Every loop compounds latency, cost, and hallucination risk.
- **System One Architecture**: **Code owns the workflow and control flow.** Deterministic logic, loops, math, database queries, and side effects stay in code. Jev is called only at discrete decision forks requiring semantic judgment over unstructured context.

```
Ordinary Code (Rules, Math, Control Flow)
        │
        ├──► Need semantic judgment? ──► Jev System One (100ms, calibrated)
        │                                      │
        ◄──────────────────────────────────────┘ (Typed Answer + Probabilities)
        │
Deterministic Actions / Branching
```

---

## The Three Primitives

| Primitive | Output Structure | Core Purpose |
| :--- | :--- | :--- |
| **`Choice`** | `choice`, `probabilities`, `confidence` | Select exactly 1 option from a closed set. Best for routing and discrete classification. |
| **`Score`** | `score`, `probabilities`, `confidence` | Rate content along an ordered descriptive rubric. Best for intensity, frustration, risk. |
| **`Noul`** | `noul` (calibrated probability 0.0 to 1.0) | Assert whether a condition is true. Best for binary checks, presence, and multi-label tags. |

*Deep Dive*: See [references/primitives_and_sdk.md](references/primitives_and_sdk.md) for full Python (`typesafe-sdk`) and TypeScript (`@typesafe-ai/sdk`) implementations.

---

## 7 Core Best Practices for Jev

### 1. Atomic Question Decomposition (The Most Critical Rule)
Never ask broad, compound questions (e.g. *"Is this email spam?"* or *"Is this a good candidate?"*).
- Broad questions bury multiple subjective judgments behind a single opaque output.
- **Decompose into single-factor atomic questions**:
  - `requests_credentials`: Does the message ask for passwords?
  - `sender_domain_mismatch`: Does display name conflict with email domain?
  - `unexpected_reward`: Does it claim an unsolicited prize?
- Atomic questions expose individual factors so code can inspect, weight, and tune them independently.

### 2. Speculative Fan-Out
Jev evaluates all questions in parallel over the same state with virtually no latency penalty.
- **Anti-pattern**: Classify category -> wait 1s -> query sub-severity -> wait 1s.
- **Best Practice**: Bundle all possible questions across all potential branches into **one single request**. Let code inspect the primary routing decision and read only the relevant speculative answers, ignoring the rest.

### 3. Structured State & Backticked JSON Paths
- Pass structured JSON dictionaries into `state`.
- In question `instructions`, reference exact fields using backticks (e.g. `` Does `ticket.message` conflict with `customer.plan`? ``).
- This eliminates ambiguity, prevents context rot, and avoids multi-hop indirection.

### 4. Contrastive Criteria Engineering
Jev is a literal reader. Avoid circular or vague criteria (e.g. `billing: billing issues`).
- Define structured criteria with 3 elements:
  1. `what`: What this option explicitly covers.
  2. `not_for`: What belongs to competing options.
  3. `examples`: Real-world phrasing samples.

### 5. Confidence-Gated Routing (Two-Axis Decisions)
Every Choice and Score answer returns both `probabilities` and `confidence`:
- **Probability**: How likely an outcome is.
- **Confidence**: Distribution concentration (peak vs spread).
- Apply a **3-tier risk policy**:
  - **High confidence (>= 0.80)**: Auto-execute.
  - **Medium confidence (0.50 to 0.79)**: Request user confirmation or flag for review.
  - **Low confidence (< 0.50)**: Global fallback (route to human or escalate to System Two LLM).
- *Risk Scaling*: Set higher confidence thresholds for destructive actions than for read-only actions.

### 6. Composite Scoring in Code (Never in Jev)
Do not ask Jev to balance multiple weights or calculate an overall score.
- Measure each dimension with an atomic `Score` or `Noul`.
- Combine them in code using weighted formulas:
  `final_score = 0.4 * noul_a + 0.35 * score_b_norm + 0.25 * noul_c`
- Changing weights or business rules never requires re-running model inference.

### 7. Selection Over Generation
Instead of asking an LLM to generate or extract a string (which hallucinates):
1. Extract candidate values in code using regex or basic parsers (e.g. all dates, amounts, links).
2. Ask Jev via `Choice` to select which candidate satisfies the criteria.
3. Code copies the selected candidate verbatim.

---

## Known Jagged Edges (Jev 1.13 Failure Modes)

| Fragile in Jev | Failure Root Cause | Production Mitigation |
| :--- | :--- | :--- |
| **Counting / Tallying** | Jev recognizes patterns, not counts | Count in code (`len()`, regex). For semantic items, map items to parallel Nouls and `sum()` in code. |
| **Arithmetic & Math** | Jev is not a calculator | Do all arithmetic, percentages, and deltas in Python/TypeScript. |
| **Date/Time Comparisons** | Jev reads dates as text, not timestamps | Extract date parts via `Choice`, parse into native `datetime`, and compare in code. |
| **Deep Indirection** | Double negatives and property-of-property degrade accuracy | Flatten state; point directly to fields with backticked paths. |
| **Bloated State** | Irrelevant text causes context rot | Filter and prune state before sending; keep context tight. |
| **Structural Invariance** | Separate questions are isolated ($P(A) + P(\neg A) \neq 1$) | Do not assume mathematical identity between separate questions. |

*Full Catalog*: Read [references/jaggedness_and_pitfalls.md](references/jaggedness_and_pitfalls.md) for full examples.

---

## Agent Navigation: 2-Stage Skill Suggestion

To manage large skill catalogs (100+ skills) without context bloat:
1. **Stage 1 (Wide Triage)**: Run 1 `Choice` across all skill names (index descriptions) + 3 Gate `Nouls` (asking whether an action is needed). If gate average < 0.30, stay quiet.
2. **Stage 2 (Shortlist Rerank)**: Run 1 `Choice` over top 3 candidates (with full description + 700 chars of SKILL.md) + 1 absolute `Noul` per candidate (`fits::{name}`). If max fit < 0.30, drop.
3. **Injection**: Append a single `<skill_relevance>` tag to the agent system prompt.
- *Result*: 2.3x fewer wrong loads, 2.4x fewer needless loads, preserving prompt prefix caching.
- *Cookbook*: Read [references/agent_navigation_cookbook.md](references/agent_navigation_cookbook.md).

---

## Bundled Resources

- **`references/`**:
  - `primitives_and_sdk.md`: Choice, Score, Noul specs, Python/TS SDK examples, and HTTP schema.
  - `architecture_patterns.md`: Deep dive on Speculative Fan-out, Confidence gating, and Composite scoring.
  - `agent_navigation_cookbook.md`: Complete implementation of the 2-stage Hermes skill suggestion pipeline.
  - `jaggedness_and_pitfalls.md`: Comprehensive catalog of Jev 1.13 failure modes and workarounds.
- **`scripts/`**:
  - `typesafe_eval.py`: CLI tool to calculate Choice confidence, validate JSON paths, and check request payloads for known pitfalls.
