---
name: consult-magi
description: Consult MAGI for a structured 2-of-3 verdict on a proposal, plan, diagnosis, investment, code change, task edit, or other consequential decision. Use when the user asks for MAGI, a vote, a council review, independent perspectives, or a safety/correctness/alternative check before acting.
---

# Consult MAGI

MAGI is a three-perspective review system:

- **Melchior** asks: is this correct?
- **Balthasar** asks: is this safe?
- **Caspar** asks: is there a better way?

Use MAGI for consequential choices, proposals, risky changes, expensive decisions, health/finance reasoning, task edits, and moments where the user explicitly asks to consult MAGI.

## Standard Call

Use `consult_magi`. It runs the three independent reviewers sequentially, then sends their complete responses to the MAGI aggregator. Every call uses the minimal `spawn_agent` runtime: only named Markdown instructions and the supplied prompt, with its own full model context window.

Tool call shape:

```json
{
  "prompt": "Proposal: <single yes/no decision>\n\nRationale: <why this is being considered>\n\nMaterial: <facts, context, constraints, alternatives considered>\n\nStakes and reversibility: <what happens if wrong, how reversible it is>"
}
```

After `consult_magi` returns, summarize the verdict in plain language and include the full verdict block if it is concise.

## Proposal Format

MAGI works best when the prompt contains:

- **Decision**: a single yes/no question.
- **Rationale**: one paragraph explaining why.
- **Material**: the facts, context, constraints, evidence, and alternatives needed to judge.
- **Stakes and reversibility**: what goes wrong if the decision is bad, and how hard it is to undo.

If the user has not provided enough material, ask for the missing facts or draft a conservative proposal from available context and clearly label assumptions.

## Individual Perspectives

Usually use `consult_magi`. Use `spawn_agent` with an individual named reviewer when the user asks for one lens:

- `magi-melchior` for correctness and evidence.
- `magi-balthasar` for risk, safety, and reversibility.
- `magi-caspar` for alternatives and reframing.

## Rules

- Do not pretend to consult MAGI without a `consult_magi` result.
- Do not call MAGI for tiny reversible choices unless the user asks.
- Do not bury a sharp dissent; call it out.
- If `consult_magi` is unavailable or returns an error, say that MAGI could not be consulted and continue with your own clearly labeled analysis.
