# TypeSafe Primitives & SDK Reference

TypeSafe's System One model (Jev) evaluates a provided `state` against a dictionary of typed `questions` in parallel, returning typed answers and calibrated probability distributions without text generation or JSON parsing.

---

## 1. The Three AI Primitives

| Primitive | Purpose | Returned Fields | When to Choose |
| :--- | :--- | :--- | :--- |
| **`Choice`** | Select 1 option from a discrete closed set | `choice: str`<br/>`probabilities: dict[str, float]`<br/>`confidence: float` | Categorization, intent routing, selecting among competing alternatives, extracting bounded options (e.g. month). |
| **`Score`** | Rate state on an ordered descriptive rubric | `score: float`<br/>`probabilities: list[float]`<br/>`confidence: float` | Intensity, degree, severity, frustration, quality rating along an ordered continuum. |
| **`Noul`** | Determine whether a statement is true | `noul: float` (0.0 to 1.0) | Binary assertion, presence check, guardrail, filtering, multi-label classification (using multiple Nouls in parallel). |

*Note on Noul*: A `Noul` returns a single calibrated probability (0.0–1.0) that the condition is true. It does not return a separate `confidence` field because a probability near 0.5 already explicitly indicates uncertainty.

---

## 2. Question Definition & Structured Criteria

Jev answers best when instructions and criteria provide clear boundaries, contrastive definitions, and concrete examples.

### Choice Question
```python
from typesafe_sdk import Choice

category_question = Choice(
    instructions={
        "question": "Which department should handle this customer inquiry?",
        "focus": "Classify the customer's primary underlying request.",
    },
    criteria={
        "billing": {
            "what": "Invoices, payment charges, refunds, subscription plans",
            "not_for": "Order delivery tracking, password resets",
            "examples": ["I was charged twice", "Can I get a VAT invoice?"],
        },
        "technical_support": {
            "what": "Software bugs, error messages, API failures, crashes",
            "not_for": "Account login credentials, billing disputes",
            "examples": ["API returns 500 error", "App crashes on launch"],
        },
        "account_access": {
            "what": "Login trouble, MFA resets, password changes, permissions",
            "not_for": "Billing upgrades or product bug reports",
            "examples": ["Forgot my password", "Lost my 2FA authenticator"],
        },
    },
)
```

### Score Question
```python
from typesafe_sdk import Score

frustration_question = Score(
    instructions={
        "question": "How frustrated or angry does the customer appear?",
        "inspect": "`ticket.message`",
        "focus": "Judge expressed emotional tone, not technical issue severity.",
    },
    criteria=[
        {
            "level": 0,
            "what": "Calm, objective, matter-of-fact",
            "signals": ["Neutral wording", "Describes issue without emotional commentary"],
        },
        {
            "level": 1,
            "what": "Annoyed or impatient, but polite and constructive",
            "signals": ["Mentions inconvenience", "Expresses minor frustration"],
        },
        {
            "level": 2,
            "what": "Extremely angry, aggressive, or threatening churn/legal action",
            "signals": ["Hostile wording", "Threatens cancellation", "ALL CAPS complaints"],
        },
    ],
)
```

### Noul Question
```python
from typesafe_sdk import Noul, NoulCriteria

refund_noul = Noul(
    instructions={
        "question": "Does the user explicitly request a refund or monetary credit?",
        "inspect": "`ticket.message`",
        "focus": "Require an explicit demand for money back or credit, not just an error complaint.",
    },
    criteria=NoulCriteria(
        true={
            "what": "Customer explicitly requests money back, refund, or bill credit",
            "examples": ["Please refund the fee", "Give me my money back"],
        },
        false={
            "what": "Customer complains about a charge or asks for clarification without requesting a refund",
            "examples": ["Why was this $15 higher?", "Can you explain this line item?"],
        },
    ),
)
```

---

## 3. State Structuring & JSON Path References

Keep `state` structured (nested JSON dictionaries or arrays). In your question instructions, use **backticked paths** to direct Jev to the exact data fields:

```python
state = {
    "user": {
        "id": "usr_9981",
        "tier": "enterprise",
    },
    "ticket": {
        "message": "We have an outage in our EU production cluster.",
        "received_at": "2026-09-30T10:15:00Z",
    },
    "sla_policy": {
        "urgent_criteria": "Production downtime on enterprise tier accounts",
    },
}

# The question references specific fields directly:
question = Noul(
    instructions="Does `ticket.message` describe an issue that meets `sla_policy.urgent_criteria` for `user.tier`?"
)
```

---

## 4. Python SDK Usage

Install:
```bash
pip install typesafe-sdk
```

### Synchronous Client
```python
import os
from typesafe_sdk import TypeSafeClient, Choice, Score, Noul

client = TypeSafeClient(
    api_key=os.environ.get("TYPESAFE_API_KEY"),
    model="jev-latest", # or "jev-1.13"
    timeout=30.0,
)

response = client.system_one(
    state={"text": "I was double charged on invoice #104."},
    questions={
        "topic": Choice(
            instructions="What is the topic?",
            criteria={"billing": "Payment and charges", "tech": "Bugs"},
        ),
        "is_urgent": Noul(instructions="Is this an emergency?"),
    },
)

print(response.answers["topic"].choice)         # "billing"
print(response.answers["topic"].probabilities)  # {"billing": 0.98, "tech": 0.02}
print(response.answers["topic"].confidence)     # 0.96
print(response.answers["is_urgent"].noul)       # 0.12
```

### Asynchronous Client
```python
import asyncio
import os
from typesafe_sdk import AsyncTypeSafeClient, Choice, Noul

async def main():
    async with AsyncTypeSafeClient(api_key=os.environ["TYPESAFE_API_KEY"]) as client:
        response = await client.system_one(
            state={"payload": "Suspicious login from unexpected IP."},
            questions={
                "risk": Noul(instructions="Does this represent an immediate account takeover risk?")
            },
        )
        print(f"Risk probability: {response.answers['risk'].noul:.3f}")

asyncio.run(main())
```

---

## 5. TypeScript / JavaScript SDK Usage

Install:
```bash
npm install @typesafe-ai/sdk
# or: bun add @typesafe-ai/sdk / pnpm add @typesafe-ai/sdk
```

### TypeScript Example
```typescript
import { TypeSafeClient, choice, score, noul } from "@typesafe-ai/sdk";

const client = new TypeSafeClient({
  apiKey: process.env.TYPESAFE_API_KEY,
  model: "jev-latest",
});

async function triage() {
  const result = await client.systemOne({
    state: {
      message: "I cannot sign into my account after changing phones.",
    },
    questions: {
      intent: choice({
        instructions: "Determine the primary support intent",
        criteria: {
          auth_recovery: "MFA, login, or password recovery",
          general_query: "Product questions",
        },
      }),
      frustration: score({
        instructions: "Rate customer frustration",
        criteria: ["Calm", "Annoyed", "Extremely frustrated"],
      }),
      needs_escalation: noul({
        instructions: "Does this require executive escalation?",
      }),
    },
  });

  const intent = result.answers.intent;
  console.log(`Choice: ${intent.choice}, Confidence: ${intent.confidence}`);
  console.log(`Frustration Score: ${result.answers.frustration.score}`);
  console.log(`Needs Escalation: ${result.answers.needs_escalation.noul > 0.8}`);
}
```

---

## 6. Raw HTTP API Reference

If not using an SDK, invoke the API directly via HTTP:

- **Endpoint**: `POST https://api.typesafe.ai/v1/systemone`
- **Headers**:
  - `Authorization: Bearer <TYPESAFE_API_KEY>`
  - `Content-Type: application/json`
- **Request Payload**:
```json
{
  "model": "jev-latest",
  "state": {
    "ticket": "Can I cancel my annual subscription and get a refund?"
  },
  "questions": {
    "intent": {
      "type": "choice",
      "instructions": "What is the primary request?",
      "criteria": {
        "cancel_refund": "Cancel subscription and refund balance",
        "plan_switch": "Switch to monthly or different plan",
        "general_inquiry": "Asking about features or terms"
      }
    },
    "urgent": {
      "type": "noul",
      "instructions": "Is the customer requesting immediate emergency action?"
    }
  }
}
```
- **Response Format**:
```json
{
  "model": "jev-1.13",
  "answers": {
    "intent": {
      "type": "choice",
      "choice": "cancel_refund",
      "probabilities": {
        "cancel_refund": 0.94,
        "plan_switch": 0.04,
        "general_inquiry": 0.02
      },
      "confidence": 0.91
    },
    "urgent": {
      "type": "noul",
      "noul": 0.08
    }
  },
  "usage": {
    "input_tokens": 128,
    "output_tokens": 42
  }
}
```
