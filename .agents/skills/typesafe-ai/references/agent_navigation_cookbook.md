# Agent Navigation & Skill Selection Cookbook

This cookbook documents how to use TypeSafe Jev as a fast, calibrated System One router to pick the right skill for coding agents from large catalogs (e.g., 100+ skills in Hermes, Claude Code, or Codex), reducing wrong skill loads by 2.3x and needless loads by 2.4x while preserving prompt prefix caching.

---

## The Challenge with Large Skill Catalogs

When an agent carries dozens or hundreds of skills:
1. **Context Window Bloat & Context Rot**: Stuffing full SKILL.md files into the system prompt wastes tens of thousands of tokens and degrades reasoning.
2. **Truncation Blindness**: Truncating descriptions to 50–60 characters makes lookalike skills indistinguishable (e.g. `powerpoint` vs `pptx-author`).
3. **Needless Loads on Uncovered Tasks**: An agent presented with a long list of skill names tends to guess and load irrelevant skills even when the user just asked an everyday conceptual question (*"Explain what a monad is"*).

---

## The Two-Stage Architecture

Instead of letting the generative LLM guess, execute **two lightweight TypeSafe Jev calls** before the agent's turn:

```mermaid
flowchart TD
    REQ["User Request"] --> C1["Stage 1: Wide Roster Triage (1 Call)"]
    subgraph C1_details["Stage 1"]
        Q1["Choice: which of 100+ skills fits?<br/>(using 1-line index descriptions)"]
        G1["3 Gate Nouls: Does this request need a skill at all?<br/>· acts on files/services?<br/>· follows documented procedure?<br/>· prose suffices? (inverted)"]
    end

    C1 --> G_CHECK{"Gate Score >= 0.30?"}
    G_CHECK -- "No" --> STAY_QUIET["Suggest Nothing (Zero context bloat)"]

    G_CHECK -- "Yes (Top 3 Candidates)" --> C2["Stage 2: Shortlist Reranking (1 Call)"]
    subgraph C2_details["Stage 2"]
        Q2["Choice: which of the 3 candidates?<br/>(using full descriptions + 700 chars of SKILL.md)"]
        F2["3 Fit Nouls: Does skill X specifically do what is asked?<br/>(one absolute noul per candidate)"]
    end

    C2 --> F_CHECK{"Max Fit Score >= 0.30?"}
    F_CHECK -- "No" --> STAY_QUIET
    F_CHECK -- "Yes" --> INJECT["Inject Winner into Prompt<br/>&lt;skill_relevance&gt;Relevant: skill_name&lt;/skill_relevance&gt;"]
```

---

## Implementation Details

### Stage 1: Wide Roster Triage
```python
from typesafe_sdk import Choice, Noul, TypeSafeClient

CHOICE_INSTRUCTIONS = (
    "Which of these skills, if any, is the right one to load to help with the user's latest request?"
)

GATE_QUESTIONS = {
    "acts_on_user_system": (
        "Is the assistant being asked to act on the user's files, accounts, devices, "
        "or online services, rather than only to explain or advise?"
    ),
    "would_follow_documented_procedure": (
        "Would a careful expert answering this consult a specific documented procedure "
        "or set of commands, rather than answering from general understanding?"
    ),
    "prose_suffices": (
        "Could a knowledgeable generalist fully satisfy this request in prose, with "
        "no tools, no documentation, and no access to the user's files or accounts?"
    ),
}
INVERTED = {"prose_suffices"}

def stage_1_triage(client: TypeSafeClient, request_text: str, roster: list[dict]):
    # One Choice over all skills + 3 Gate Nouls in a single request
    questions = {
        "which": Choice(
            instructions=CHOICE_INSTRUCTIONS,
            criteria={s["name"]: s["description"] for s in roster},
        )
    }
    for k, prompt in GATE_QUESTIONS.items():
        questions[f"gate::{k}"] = Noul(instructions=prompt)

    res = client.system_one(
        state={"request": request_text},
        questions=questions,
        model="jev-latest",
    )

    # Calculate gate score: oriented average of the 3 gate nouls
    gate_values = [
        (1.0 - ans.noul) if k in INVERTED else ans.noul
        for k, ans in res.answers.items() if k.startswith("gate::")
    ]
    gate_score = sum(gate_values) / len(gate_values)

    # Top candidates sorted by Choice probability
    ranked = sorted(
        res.answers["which"].probabilities.items(), key=lambda kv: -kv[1]
    )
    return gate_score, [name for name, _ in ranked[:3]]
```

### Stage 2: Shortlist Reranking
```python
RERANK_INSTRUCTIONS = (
    "Exactly one of these skills is the right one to load for the user's latest "
    "request. Which one? Read what each actually does, not just its name."
)

def stage_2_rerank(client: TypeSafeClient, request_text: str, candidate_names: list[str], roster_by_name: dict):
    # Choice with detailed criteria + absolute fits nouls
    criteria = {
        name: f"{roster_by_name[name]['description_full']} — {roster_by_name[name]['body'][:700]}"
        for name in candidate_names
    }
    questions = {
        "which": Choice(instructions=RERANK_INSTRUCTIONS, criteria=criteria)
    }
    for name in candidate_names:
        questions[f"fits::{name}"] = Noul(
            instructions=(
                f"Does the skill '{name}' do the specific thing the user's request asks for? "
                f"It is described as: {roster_by_name[name]['description_full']}"
            )
        )

    res = client.system_one(
        state={"request": request_text},
        questions=questions,
        model="jev-latest",
    )

    winner = res.answers["which"].choice
    fits = {
        k.removeprefix("fits::"): ans.noul
        for k, ans in res.answers.items() if k.startswith("fits::")
    }
    max_fit = max(fits.values())

    return winner, max_fit
```

### End-to-End Suggestion & Context Injection
```python
GATE_THRESHOLD = 0.30
FITS_THRESHOLD = 0.30

def suggest_skill(client: TypeSafeClient, request_text: str, roster: list[dict]) -> str | None:
    roster_by_name = {s["name"]: s for s in roster}

    gate_score, candidates = stage_1_triage(client, request_text, roster)
    if gate_score < GATE_THRESHOLD:
        return None  # The request doesn't need a skill (e.g. conversational question)

    winner, max_fit = stage_2_rerank(client, request_text, candidates, roster_by_name)
    if max_fit < FITS_THRESHOLD:
        return None  # None of the top candidates actually fit the specific task

    return winner

def render_navigation_block(suggested_skill: str | None) -> str:
    """Appended after static system instructions to preserve prefix caching."""
    if suggested_skill:
        return (
            f"\n\n<skill_relevance>\n"
            f"Relevant to the current request: {suggested_skill}. "
            f"Ignore this if it does not fit what the user actually asked for.\n"
            f"</skill_relevance>"
        )
    return (
        "\n\n<skill_relevance>\n"
        "No skill in the roster appears relevant to this request.\n"
        "</skill_relevance>"
    )
```

---

## Empirical Benchmark Results (Nous Research Hermes Evaluation)

Tested across **488 requests** (315 covered by 171 distinct skills, 173 uncovered test requests) against `claude-haiku-4-5-20251001`:

| Strategy | Wrong Loads (Covered) | Needless Loads (Uncovered) | Round-Trip Cost |
| :--- | :--- | :--- | :--- |
| Agent alone (truncated index only) | **16.8%** | **9.8%** | Baseline |
| **Agent + TypeSafe Jev Suggestion** | **7.3%** *(2.3x fewer)* | **4.0%** *(2.4x fewer)* | +~200 ms Jev latency |
| Oracle (Perfect ceiling) | 2.5% | 1.2% | Theoretical limit |

### Why This Works
1. **Decouples Roster Discovery from Heavy LLM**: Jev acts as an indexed retrieval filter before generating tool calls.
2. **Protects Prompt Caching**: The static skill list in the prompt never changes; only a dynamic 1-line tag is appended at the very end.
3. **Dual Confirmation**: Choice settles *which* skill is relatively best; Gate & Fit Nouls settle *whether* any skill is needed at all.
