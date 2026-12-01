# Jev Jagged Edges & Pitfalls Catalog (jev-1.13)

While TypeSafe's Jev model is fast, calibrated, and strong at common-sense semantic judgments, it has specific architectural boundaries and jagged edges. Understanding these failure modes prevents bugs and ensures predictable production behavior.

---

## Quick Reference: What NOT to Do with Jev

| What Breaks in Jev | Why it Fails | What to Do in Code Instead |
| :--- | :--- | :--- |
| **Counting items / characters** | Jev recognizes patterns, not discrete tallies | Count in code via `len()`, regex, or iterate items with individual Nouls and `sum()`. |
| **Arithmetic & calculations** | Jev is not a calculator; cannot compute sums, taxes, or deltas | Compute all math deterministically in standard code. |
| **Date & time ordering** | Jev reads dates as text strings, not timestamps | Extract date parts via `Choice`, parse into `datetime` in code, and compare in code. |
| **Multi-hop indirection** | Deep nested property lookups and double negatives degrade accuracy | Flatten input state and point directly to fields using backticks (`` `ticket.user.tier` ``). |
| **Large bloated state** | Jev suffers from context rot when fed irrelevant text | Filter context before sending; only supply fields required by the active questions. |
| **Assuming structural identities** | Separate questions are evaluated in isolation; $P(A) + P(\neg A) \neq 1.0$ | Do not rely on mathematical invariance across independent questions. |
| **Attempting text generation** | Jev is a System One model with fixed categorical outputs | Use regex/LLM to generate candidates, then let Jev select via `Choice`. |

---

## Detailed Failure Modes & Code Solutions

### 1. Counting & Math

#### The Failure Mode
Asking Jev:
- *"How many words are in this paragraph?"*
- *"Count how many items in this list are fruits."*
- *"Is the price on line 1 plus line 2 equal to line 3?"*

Jev does not maintain an internal counter. It will hallucinate counts on lists longer than 2–3 items.

#### The Best Practice: Map-and-Sum in Code
If the candidates need semantic judgment (e.g. which strings are fruits), evaluate each item in parallel with a `Noul` and sum in code:

```python
items = ["apple", "typesafe", "orange", "california", "banana", "docker"]

# Evaluate all candidates in parallel in ONE call
questions = {
    f"is_fruit_{i}": Noul(instructions=f"Is `items[{i}]` a fruit?")
    for i in range(len(items))
}

res = client.system_one(state={"items": items}, questions=questions)

# Sum the results in Python:
THRESHOLD = 0.50
fruit_count = sum(1 for i in range(len(items)) if res.answers[f"is_fruit_{i}"].noul > THRESHOLD)
# fruit_count == 3 (apple, orange, banana)
```

---

### 2. Date & Time Comparison

#### The Failure Mode
Asking Jev:
- *"Did event A happen before event B?"*
- *"Does the invoice date fall within the 30-day grace period from today?"*

Jev sees dates as literal strings like `"2026-04-12"` or `"next Tuesday"` and cannot perform calendar math, timezone shifts, or chronological ordering.

#### The Best Practice: Extract via Choice, Compute in Code
Turn date extraction into a closed-set `Choice` (or regex), then construct native `datetime` objects in code:

```python
from datetime import datetime, timezone

# Let Jev extract month if expressed in unstructured prose
questions = {
    "month": Choice(
        instructions="Which month is referenced in the contract effective date?",
        criteria={
            "01": "January", "02": "February", "03": "March",
            "04": "April", "05": "May", "06": "June",
            "07": "July", "08": "August", "09": "September",
            "10": "October", "11": "November", "12": "December",
            "none": "No month is mentioned"
        }
    )
}
# Then validate and compare timestamps using Python's datetime library
```

---

### 3. Literal Reading & Contrastive Criteria

#### The Failure Mode
Jev answers the exact words written, not the implied human intention. Vague criteria like `"technical: technical issues"` lead to confusion when a user asks about password resets (is that technical support or account security?).

#### The Best Practice: Contrastive Definitions
Use structured criteria with `what`, `not_for`, and `examples`:
```python
criteria = {
    "technical_bug": {
        "what": "Errors, crashes, API failures, or broken functionality",
        "not_for": "Login difficulties, forgotten passwords, or feature requests",
        "examples": ["App throws 500 error", "Screen freezes after checkout"],
    },
    "account_auth": {
        "what": "Login issues, MFA resets, forgotten passwords",
        "not_for": "Software crashes or billing disputes",
        "examples": ["Cannot sign in", "Reset my 2FA token"],
    },
}
```

---

### 4. Structural Invariance Fallacy

#### The Failure Mode
Developers often assume:
$$P(\text{refund}) + P(\text{not refund}) == 1.0$$
or that a `Noul` with probability `0.85` means the exact same thing as a two-option `Choice` where `yes` gets `0.85`.

In reality:
- `Choice` is **relative**: it forces probability mass into a closed distribution across competing options.
- `Noul` is **absolute**: each Noul evaluates standalone truth independently. Two opposite Nouls can both return `> 0.50` if the text contains ambiguous or contradictory evidence.

#### The Best Practice
- Use `Choice` when you need to select the single best option among competing alternatives.
- Use `Noul` when you need an absolute threshold on whether a specific condition holds.
- Never expect mathematical identities ($P + (1-P) = 1$) across separate questions.

---

### 5. Context Rot & State Bloat

#### The Failure Mode
Passing entire 50-page PDFs or 20,000-line log files into `state`. Jev's calibration degrades when surrounded by excessive unrelated text.

#### The Best Practice: Filter First
1. Use deterministic code or BM25/vector search to retrieve the top 3–5 relevant passages or fields.
2. Structure the `state` with distinct JSON keys.
3. Reference the specific keys in backticks inside the instructions.
