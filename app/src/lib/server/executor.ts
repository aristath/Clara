import type { Workflow, FlowStep } from "$lib/types/workflow"
import type { Settings } from "./settings"
import { createLLMClient } from "./llm"
import { connectAllMCPServers, disconnectAllMCPServers, toOpenAITools, callMCPTool, type MCPClientHandle } from "./mcp"
import { getBuiltinToolDefinitions, callBuiltinTool } from "./tools"
import { resolveAgent } from "./agents"
import type OpenAI from "openai"

export type ExecutionEvent =
	| { type: "node:start";    id: string; label: string }
	| { type: "node:complete"; id: string; label: string; output: string }
	| { type: "node:skip";     id: string; label: string }
	| { type: "node:error";    id: string; label: string; error: string }
	| { type: "magi:output";   id: string; label: string; output: string }
	| { type: "done" }

// ── Template substitution ─────────────────────────────────────────────────

function substitute(template: string, outputs: Map<string, string>, item?: string): string {
	let result = template.replace(/\{\{([\w-]+)\.output\}\}/g, (_, id) =>
		outputs.has(id) ? outputs.get(id)! : `{{${id}.output}}`
	)
	if (item !== undefined) {
		result = result.replace(/\{\{item\}\}/g, item)
		result = result.replace(/\{\{item\.([\w-]+)\}\}/g, (match, key) => {
			try {
				const parsed = JSON.parse(item)
				return typeof parsed === "object" && parsed !== null && key in parsed
					? String(parsed[key])
					: match
			} catch {
				return match
			}
		})
	}
	return result
}

function parseItems(raw: string, parseAs: "lines" | "json-array"): string[] {
	if (parseAs === "json-array") {
		try {
			const parsed = JSON.parse(raw)
			if (Array.isArray(parsed)) {
				return parsed.map((x) => (typeof x === "string" ? x : JSON.stringify(x)))
			}
			console.warn("parseItems: JSON array expected but got:", typeof parsed, "— falling back to line split")
		} catch {
			console.warn("parseItems: JSON parse failed — falling back to line split")
		}
	}
	return raw.split("\n").map((s) => s.trim()).filter(Boolean)
}

function parseYesNoAnswer(raw: string): "true" | "false" {
	const normalized = raw.trim().toLowerCase()
	if (/^yes\b/.test(normalized)) return "true"
	if (/^no\b/.test(normalized)) return "false"
	if (/\byes\b/.test(normalized) && !/\bno\b/.test(normalized)) return "true"
	if (/\bno\b/.test(normalized) && !/\byes\b/.test(normalized)) return "false"
	throw new Error(`Condition answer must clearly start with yes or no. Received: ${raw.slice(0, 120)}`)
}

// ── LLM tool-call loop ─────────────────────────────────────────────────────

async function runWithTools(
	client: OpenAI,
	model: string,
	userContent: string,
	mcpHandles: MCPClientHandle[],
	opts?: { systemPrompt?: string; temperature?: number }
): Promise<string> {
	const allTools = [...getBuiltinToolDefinitions(), ...toOpenAITools(mcpHandles)]
	const messages: OpenAI.Chat.ChatCompletionMessageParam[] = [
		...(opts?.systemPrompt ? [{ role: "system" as const, content: opts.systemPrompt }] : []),
		{ role: "user", content: userContent },
	]

	while (true) {
		const res = await client.chat.completions.create({
			model,
			messages,
			tools: allTools.length > 0 ? allTools : undefined,
			temperature: opts?.temperature,
			stream: false,
		})

		const choice = res.choices[0]
		if (!choice) return ""

		const msg = choice.message
		messages.push(msg)

		if (!msg.tool_calls || msg.tool_calls.length === 0) {
			return msg.content ?? ""
		}

		for (const tc of msg.tool_calls) {
			if (tc.type !== "function") continue
			const fn = (tc as OpenAI.Chat.ChatCompletionMessageFunctionToolCall).function
			let toolResult: string
			try {
				const args = JSON.parse(fn.arguments || "{}")
				toolResult = (await callBuiltinTool(fn.name, args)) ?? (await callMCPTool(mcpHandles, fn.name, args))
			} catch (err: any) {
				toolResult = `Error running tool "${fn.name}": ${err.message}`
			}
			messages.push({ role: "tool", tool_call_id: tc.id, content: toolResult })
		}
	}
}

// ── Recursive step executor ───────────────────────────────────────────────

async function* executeSteps(
	steps: FlowStep[],
	outputs: Map<string, string>,
	item: string | undefined,
	client: OpenAI,
	model: string,
	mcpHandles: MCPClientHandle[],
): AsyncGenerator<ExecutionEvent, string> {
	let lastOutput = ""

	for (const step of steps) {
		yield { type: "node:start", id: step.id, label: step.label }

		try {
			if (step.type === "prompt") {
				const content = substitute(step.config.prompt, outputs, item)
				const output = await runWithTools(client, model, content, mcpHandles)
				outputs.set(step.id, output)
				lastOutput = output
				yield { type: "node:complete", id: step.id, label: step.label, output }

			} else if (step.type === "condition") {
				const q = substitute(step.config.question, outputs, item)
				const prompt = lastOutput
					? `Context:\n---\n${lastOutput}\n---\n\nAnswer with a single word, yes or no: ${q}`
					: `Answer with a single word, yes or no: ${q}`
				const branch = parseYesNoAnswer(await runWithTools(client, model, prompt, mcpHandles))
				const answer = branch === "true" ? "yes" : "no"
				outputs.set(step.id, answer)
				lastOutput = answer
				yield { type: "node:complete", id: step.id, label: step.label, output: answer }

				const branchSteps = branch === "true" ? step.yes : step.no
				const gen = executeSteps(branchSteps, outputs, item, client, model, mcpHandles)
				let r = await gen.next()
				while (!r.done) { yield r.value; r = await gen.next() }
				if (r.value) lastOutput = r.value

			} else if (step.type === "magi") {
				const agent = await resolveAgent("magi")
				if (!agent) throw new Error("MAGI agent not found — check agents/magi.md")
				const content = substitute(step.config.prompt, outputs, item)
				const output = await runWithTools(client, model, content, mcpHandles, {
					systemPrompt: agent.systemPrompt,
					temperature: agent.temperature,
				})
				outputs.set(step.id, output)
				lastOutput = output
				yield { type: "magi:output", id: step.id, label: step.label, output }
				yield { type: "node:complete", id: step.id, label: step.label, output }

			} else {
				const sourceOutput = outputs.get((step as Extract<FlowStep, { type: "loop" }>).config.stepId) ?? ""
				const items = parseItems(sourceOutput, step.config.parseAs)
				const iterationOutputs: string[] = []

				for (const loopItem of items) {
					const iterOutputs = new Map(outputs)
					const gen = executeSteps(step.body, iterOutputs, loopItem, client, model, mcpHandles)
					let r = await gen.next()
					while (!r.done) { yield r.value; r = await gen.next() }
					iterationOutputs.push(r.value)
				}

				const loopOutput = iterationOutputs.join("\n\n---\n\n")
				outputs.set(step.id, loopOutput)
				lastOutput = loopOutput
				yield {
					type: "node:complete",
					id: step.id,
					label: step.label,
					output: `Completed ${items.length} iteration${items.length !== 1 ? "s" : ""}`,
				}
			}

		} catch (err: any) {
			yield { type: "node:error", id: step.id, label: step.label, error: err.message }
			return lastOutput
		}
	}

	return lastOutput
}

// ── Public entry point ────────────────────────────────────────────────────

export async function* executeWorkflow(
	workflow: Workflow,
	settings: Settings
): AsyncGenerator<ExecutionEvent> {
	const client = createLLMClient(settings.llmBaseUrl, settings.llmApiKey)
	const model = settings.defaultModel
	const mcpHandles = await connectAllMCPServers(settings.mcpServers ?? [])

	try {
		const outputs = new Map<string, string>()
		const gen = executeSteps(workflow.steps, outputs, undefined, client, model, mcpHandles)
		let r = await gen.next()
		while (!r.done) { yield r.value; r = await gen.next() }
		yield { type: "done" }
	} finally {
		await disconnectAllMCPServers(mcpHandles)
	}
}
