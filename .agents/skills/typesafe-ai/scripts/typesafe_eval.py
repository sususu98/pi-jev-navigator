#!/usr/bin/env python3
"""
TypeSafe System One Evaluator & Request Validator

Utilities for validating System One request payloads, checking JSON path references,
calculating Choice confidence, and testing routing logic offline or with a live API.

Usage:
    python3 typesafe_eval.py --confidence "0.85,0.10,0.05"
    python3 typesafe_eval.py --validate-file payload.json
    python3 typesafe_eval.py --demo-triage
"""

import argparse
import json
import re
import sys
from typing import Any, Dict, List, Tuple


def calculate_choice_confidence(probabilities: Dict[str, float] | List[float]) -> float:
    """
    Calculate confidence for a Choice or Score question from its probability distribution.
    Formula: max(0.0, min(1.0, (N * max(P) - 1.0) / (N - 1.0)))
    """
    if isinstance(probabilities, dict):
        probs = list(probabilities.values())
    else:
        probs = list(probabilities)

    n = len(probs)
    if n <= 1:
        return 1.0

    peak = max(probs)
    raw = (n * peak - 1.0) / (n - 1.0)
    return max(0.0, min(1.0, round(raw, 4)))


def resolve_json_path(data: Any, path: str) -> Tuple[bool, Any]:
    """
    Check if a dot/bracket path like 'ticket.messages[0].text' exists in state.
    """
    tokens = re.findall(r"([a-zA-Z0-9_-]+)|\[(\d+)\]", path)
    curr = data
    for key, idx in tokens:
        if key:
            if isinstance(curr, dict) and key in curr:
                curr = curr[key]
            else:
                return False, None
        elif idx:
            i = int(idx)
            if isinstance(curr, list) and 0 <= i < len(curr):
                curr = curr[i]
            else:
                return False, None
    return True, curr


def validate_system_one_payload(payload: Dict[str, Any]) -> List[str]:
    """
    Validates a TypeSafe System One request payload for correctness and known pitfalls.
    """
    errors = []

    if "state" not in payload:
        errors.append("Payload missing required 'state' field.")
    state = payload.get("state")

    if "questions" not in payload or not isinstance(payload["questions"], dict):
        errors.append("Payload missing 'questions' dictionary.")
        return errors

    questions = payload["questions"]
    if not questions:
        errors.append("'questions' dictionary cannot be empty.")

    for q_id, q_data in questions.items():
        if not isinstance(q_data, dict):
            errors.append(f"Question '{q_id}' must be a dictionary.")
            continue

        q_type = q_data.get("type")
        if q_type not in ("choice", "score", "noul"):
            errors.append(f"Question '{q_id}' has invalid type '{q_type}'. Must be 'choice', 'score', or 'noul'.")

        instructions = q_data.get("instructions")
        if not instructions:
            errors.append(f"Question '{q_id}' missing 'instructions'.")
        else:
            # Extract text to search for backticked paths and pitfall patterns
            inst_text = json.dumps(instructions) if isinstance(instructions, (dict, list)) else str(instructions)

            # Check for math/counting pitfalls
            if re.search(r"\b(how many|count the|calculate the sum|add up)\b", inst_text, re.IGNORECASE):
                errors.append(
                    f"Warning [Pitfall]: Question '{q_id}' asks to count or calculate. Jev cannot reliably count or do arithmetic. Keep math in code."
                )

            # Check backticked paths against state if state is a dict
            if isinstance(state, dict):
                paths = re.findall(r"`([a-zA-Z0-9_.-]+(?:\[\d+\])?)`", inst_text)
                for p in paths:
                    found, _ = resolve_json_path(state, p)
                    if not found:
                        errors.append(f"Warning [Path]: Question '{q_id}' references '`{p}`', but path does not exist in 'state'.")

        # Type-specific criteria validation
        if q_type == "choice":
            criteria = q_data.get("criteria")
            if not isinstance(criteria, dict) or len(criteria) < 2:
                errors.append(f"Choice question '{q_id}' must have 'criteria' dict with at least 2 options.")
        elif q_type == "score":
            criteria = q_data.get("criteria")
            if not isinstance(criteria, list) or len(criteria) < 2:
                errors.append(f"Score question '{q_id}' must have 'criteria' list with at least 2 levels.")
        elif q_type == "noul":
            pass  # criteria is optional for simple noul questions

    return errors


def run_demo_triage():
    """Demonstrates offline simulated triage with confidence gating."""
    print("--- Running TypeSafe Triage Simulation ---")
    mock_probabilities = {"billing": 0.88, "technical": 0.08, "account": 0.04}
    conf = calculate_choice_confidence(mock_probabilities)
    print(f"Probabilities: {mock_probabilities}")
    print(f"Calculated Confidence: {conf:.2f}")

    if conf >= 0.80:
        print("[Action] High confidence: Auto-routing to Billing department.")
    elif conf >= 0.50:
        print("[Action] Medium confidence: Route to Billing with confirmation prompt.")
    else:
        print("[Action] Low confidence: Fallback to human review agent.")


def main():
    parser = argparse.ArgumentParser(description="TypeSafe Jev Request Validator & Evaluator")
    parser.add_argument("--confidence", help="Comma-separated probabilities to calculate Choice confidence (e.g. 0.8,0.1,0.1)")
    parser.add_argument("--validate-file", help="Path to JSON file containing TypeSafe request payload")
    parser.add_argument("--demo-triage", action="store_true", help="Run a demonstration of confidence-gated triage")

    args = parser.parse_args()

    if args.confidence:
        vals = [float(x.strip()) for x in args.confidence.split(",")]
        conf = calculate_choice_confidence(vals)
        print(f"Input probabilities: {vals}")
        print(f"Calculated Confidence: {conf}")
    elif args.validate_file:
        with open(args.validate_file, "r", encoding="utf-8") as f:
            payload = json.load(f)
        issues = validate_system_one_payload(payload)
        if not issues:
            print("Payload is completely valid and follows TypeSafe best practices.")
        else:
            print("Validation results:")
            for issue in issues:
                print(f"  - {issue}")
    elif args.demo_triage:
        run_demo_triage()
    else:
        parser.print_help()


if __name__ == "__main__":
    main()
