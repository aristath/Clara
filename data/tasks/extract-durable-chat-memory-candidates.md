---
name: "Extract Durable Chat Memory Candidates"
type: "prompt"
timeout: 0
description: "Identify durable, self-contained memory candidates from one chat review window."
output: "json"
---
Extract durable memory candidates from this one chat window.

Review window JSON:
{{item}}

Task:
Return ONLY a JSON array of strings.

Include a memory only when it is likely useful weeks or months later, such as:
- a stable user preference, constraint, habit, goal, project, relationship, health/finance context, or recurring instruction
- a decision the user made that should influence future assistance
- a correction about the user, their household, or an ongoing project

Do not include:
- transient plans, greetings, one-off troubleshooting details, model/tool errors, or assistant opinions
- raw chat excerpts
- guesses not directly supported by the transcript

Each memory string must be self-contained, third-person, and under 45 words. If nothing should be saved, return []. Do not call tools.