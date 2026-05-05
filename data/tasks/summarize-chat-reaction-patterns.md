---
name: "Summarize Chat Reaction Patterns"
type: "prompt"
timeout: 0
description: "Summarize patterns in positive and negative reactions using surrounding chat context."
---
You are reviewing a set of user reactions to an AI assistant's past responses. Each reaction includes the reacted-to message and the surrounding conversation context.

Reactions data:
{{fetch-reactions.output}}

Reaction types:
- heart = the user loved this response
- thumbs_up = the user found this response good or helpful
- thumbs_down = the user disliked this response or found it unhelpful

Your task: read each reaction carefully, considering the full context window (not just the reacted message in isolation). Identify patterns across the full set — individual reactions are noise, patterns are signal.

Write two clearly labeled summaries:

## What the user consistently liked
Describe the patterns across positively reacted responses. Be specific: tone, length, format, level of directness, use of examples, when opinions were offered, etc. Reference specific examples to support each pattern.

## What the user consistently disliked
Describe the patterns across negatively reacted responses. Same level of specificity. Reference examples.

Do not editorialize. Stick to what the data shows.