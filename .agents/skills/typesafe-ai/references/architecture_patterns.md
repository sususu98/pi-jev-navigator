# TypeSafe System One Architectural Patterns

This guide outlines core design patterns for integrating Jev and System One models into robust software systems.

---

## Pattern 1: Speculative Fan-Out

### The Problem
Traditional agentic systems execute sequential LLM calls: classify intent, wait; then ask for sub-parameters, wait; then verify safety, wait. Each serial hop adds 1–3 seconds of latency and compounds error rates.

### The Solution
Because Jev evaluates all questions in parallel over the same state with almost no extra latency (~100 ms total), send **all possible questions across all branches upfront in one request**. Code then examines the primary routing answer and inspects only the branch-relevant speculative answers, ignoring the rest.

### Architecture Diagram
```
User State ────► [ Single Jev Request: Category Choice + Bug Severity Score + Repro Steps Noul + Refund Noul ]
                         │
                         ▼ (100ms)
                     All Answers
                         │
            ┌────────────┼────────────┐
            ▼            ▼            ▼
       "bug_report"  "billing"  "feature"
            │            │            │
      Inspect bug    Inspect      Log feature
     severity & repro refund noul   request
```

### Implementation
```python
questions = {
    # Primary routing decision
    "category": Choice(
        instructions="Classify support ticket category",
        criteria={
            "bug_report": "Something is broken, throws errors, or crashes",
            "billing": "Charges, invoices, refunds, or payment queries",
            "feature_request": "Requests for new features or capabilities",
        },
    ),
    # Speculative branch A (only relevant if bug_report)
    "bug_severity": Score(
        instructions="How severe is the bug?",
        criteria=["Cosmetic", "Workaround exists", "Complete blocker"],
    ),
    "has_repro_steps": Noul(
        instructions="Does the message describe clear steps to reproduce?"
    ),
    # Speculative branch B (only relevant if billing)
    "refund_requested": Noul(
        instructions="Does the customer explicitly ask for a refund or credit?"
    ),
    # Omnipresent signal (useful on all paths)
    "frustration": Score(
        instructions="Customer emotional frustration level",
        criteria=["Calm", "Frustrated", "Extremely angry"],
    ),
}

response = client.system_one(state=ticket_state, questions=questions)
answers = response.answers

cat = answers["category"].choice

if cat == "bug_report":
    # Consume branch A answers
    if answers["bug_severity"].score >= 1.5 and answers["has_repro_steps"].noul > 0.6:
        escalate_to_oncall_engineer(ticket_id)
    else:
        add_to_bug_backlog(ticket_id)

elif cat == "billing":
    # Consume branch B answer
    refund_likely = answers["refund_requested"].noul >= 0.7
    route_to_billing(ticket_id, refund_requested=refund_likely)

elif cat == "feature_request":
    log_feature_request(ticket_id)

# Omnipresent check regardless of category
if answers["frustration"].score >= 1.5:
    mark_ticket_urgent(ticket_id)
```

---

## Pattern 2: Confidence-Gated Routing

### The Core Principle: Confidence vs Probability
- **Probability (`probabilities`)**: Measures how likely an outcome is.
- **Confidence (`confidence`)**: Measures distribution concentration (entropy). For Choice, confidence is 1.0 when 100% of probability is on one option, and 0.0 when distributed evenly.
- In TypeSafe:
  $$\text{Choice Confidence} \approx \frac{K \cdot \max(P) - 1}{K - 1}$$
  where $K$ is the number of options.

### The 3-Tier Policy
1. **High Confidence ($\ge 0.80$)**: Auto-execute without human intervention.
2. **Medium Confidence ($0.50 \le c < 0.80$)**: Proceed with caution (prompt user for confirmation, request clarification, flag for asynchronous review).
3. **Low Confidence ($< 0.50$)**: Fallback (route to human agent or invoke heavy reasoning LLM).

### Risk-Adaptive Gating
Thresholds must scale with the blast radius of the action:
```python
action = response.answers["action"]
conf = action.confidence

# 1. Global uncertainty floor: never guess blindly
if conf < 0.50:
    return route_to_human_triage(request)

# 2. Low-risk action: lower confidence threshold is acceptable
if action.choice == "view_balance":
    if conf >= 0.60:
        return show_balance_screen(user_id)
    return ask_clarification(user_id)

# 3. High-risk / Destructive action: require strict confidence + confirmation
if action.choice == "cancel_account":
    if conf >= 0.90:
        return prompt_user_double_confirmation(user_id)
    else:
        return route_to_retention_agent(user_id)
```

---

## Pattern 3: Composite Scoring & ML Feature Discovery

### The Rule: Atomic Scoring in Jev, Weighted Composition in Code
Do not ask Jev to balance multiple subjective factors in one question ("Rate this startup pitch on a scale of 1-10"). Instead, ask atomic questions for each dimension, then compute the composite score in code with transparent weights.

```python
questions = {
    "market_size": Score(
        instructions="Rate target addressable market size",
        criteria=["Niche (<$100M)", "Substantial ($100M-$1B)", "Massive ($1B+)"],
    ),
    "technical_moat": Score(
        instructions="Rate technical defensibility and moat",
        criteria=["Easily cloned wrapper", "Moderate IP / data network effect", "Deep proprietary tech"],
    ),
    "founder_clarity": Noul(
        instructions="Does the founder articulate a clear, concise go-to-market plan?"
    ),
    "has_traction": Noul(
        instructions="Does the pitch present verified revenue or organic user growth?"
    ),
}

res = client.system_one(state=pitch_deck, questions=questions).answers

# Weighted composite score in deterministic Python:
# Normalize score from [0, 2] to [0, 1]
market_norm = res["market_size"].score / 2.0
moat_norm = res["technical_moat"].score / 2.0
clarity_val = res["founder_clarity"].noul
traction_val = res["has_traction"].noul

composite_score = (
    0.35 * market_norm
    + 0.35 * moat_norm
    + 0.15 * clarity_val
    + 0.15 * traction_val
)

if composite_score >= 0.75:
    schedule_partner_meeting(pitch_id)
elif composite_score >= 0.50:
    request_data_room(pitch_id)
else:
    send_polite_pass(pitch_id)
```

*Bonus for ML Pipelines*: System One question probabilities make ideal numerical features for downstream classical machine learning models (e.g. XGBoost, CatBoost, Logistic Regression).

---

## Pattern 4: Selection Over Generation (Value Extraction)

### The Anti-Pattern
Prompting an LLM: *"Extract the transaction date and amount from this invoice and return JSON."*
LLMs frequently hallucinate formats, shift timezones, or mangle numbers.

### The Best Practice
1. **Regex / Deterministic Pre-parse**: Extract candidate values from the raw text (e.g., all dates, dollar amounts, emails, account numbers).
2. **Jev Choice Selection**: Ask Jev to select the intended candidate from the bounded list of candidates.
3. **Verbatim Normalization**: Code extracts the selected verbatim span and normalizes it.

```python
import re

text = invoice_text
candidates = list(set(re.findall(r"\$\d+(?:\.\d{2})?", text)))

# If 0 or 1 candidate, resolve deterministically in code
if len(candidates) == 1:
    total = candidates[0]
elif len(candidates) > 1:
    choice_criteria = {
        f"cand_{i}": f"Amount: {val}" for i, val in enumerate(candidates)
    }
    choice_criteria["none"] = "The invoice does not clearly state a total payable amount."

    res = client.system_one(
        state={"invoice_text": text},
        questions={
            "select_total": Choice(
                instructions="Which candidate represents the final total balance due?",
                criteria=choice_criteria,
            )
        },
    )

    winner = res.answers["select_total"].choice
    if winner != "none":
        idx = int(winner.removeprefix("cand_"))
        total = candidates[idx]
```

---

## Pattern 5: Guardrails & System One / System Two Cascades

### Fast Screening Before Heavy LLM Calls
Use Jev as a 100ms, sub-cent guardrail before invoking an expensive reasoning model (e.g. Claude Opus, o3, Gemini Pro):

```
Inbound Prompt ──► [ Jev Screening: Safety Noul + Intent Choice + Complexity Score ]
                          │
             ┌────────────┴────────────┐
             ▼                         ▼
   High Risk or Trivial?        Complex & Safe?
   (Blocked or Static Reply)     (Route to Big LLM)
```

1. Screen for prompt injection, toxic content, or out-of-scope queries with calibrated Nouls.
2. If simple or canned, respond directly from cached answers.
3. If complex and verified safe, forward to the expensive generative model.
4. On LLM completion, run a post-generation verification Noul to ensure citations and factual adherence.
