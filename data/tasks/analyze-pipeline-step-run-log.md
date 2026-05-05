---
name: "Analyze Pipeline Step Run Log"
type: "prompt"
timeout: 0
description: "Review one pipeline step run log and write a factual execution reflection."
---
Analyze the log for step "{{step_label.output}}" (id: {{step_id.output}}, path: {{step_path.output}}) from pipeline run {{run_id.output}}.

The step's log files are in: {{step_log_path.output}}/

List the directory, then read each log file in order. Each file captures this step's events: user_prompt (the prompt the LLM saw), llm_response (the model's reply), tool_call / tool_result pairs (each tool the model invoked and what came back), and step_end or step_error at the close.

Write a factual reflection of THIS step's execution:
- Was the prompt clear, or did the model spend turns on clarification?
- Were tool calls used appropriately? Wrong names, redundant calls, malformed args?
- Did any specific instruction get systematically misunderstood?
- Did the output meet the step's stated goal, or was it shallow, off-topic, or fabricated?
- If the step errored: what was the proximate cause, and could a clearer prompt or a missing skill have prevented it?

Be specific and factual. Reference concrete log entries. Do NOT fabricate.