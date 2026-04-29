import type { Workflow, FlowStep } from "$lib/types/workflow"
import type { Settings } from "./settings"
import { createLLMClient } from "./llm"
import { connectAllMCPServers, disconnectAllMCPServers, toOpenAITools, callMCPTool, type MCPClientHandle } from "./mcp"
import { getBuiltinToolDefinitions, callBuiltinTool, type ToolContext } from "./tools"
import { resolveAgent } from "./agents"
import { getDatabase, buildSchemaContext } from "./databases"
import type OpenAI from "openai"

export type ExecutionEvent =
	| { type: "node:start";    id: string; label: string }
	| { type: "node:token";    id: string; text: string }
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

// ── Streaming LLM tool-call loop ──────────────────────────────────────────

type LLMChunk =
	| { kind: "token";       text: string }
	| { kind: "tool-call";   name: string; args: string }
	| { kind: "tool-result"; name: string; result: string }
	| { kind: "done";        result: string }

async function* streamWithTools(
	client: OpenAI,
	model: string,
	userContent: string,
	mcpHandles: MCPClientHandle[],
	opts?: { systemPrompt?: string; temperature?: number; signal?: AbortSignal; toolCtx?: ToolContext }
): AsyncGenerator<LLMChunk> {
	const allTools = [...getBuiltinToolDefinitions(opts?.toolCtx), ...toOpenAITools(mcpHandles)]
	const messages: OpenAI.Chat.ChatCompletionMessageParam[] = [
		...(opts?.systemPrompt ? [{ role: "system" as const, content: opts.systemPrompt }] : []),
		{ role: "user", content: userContent },
	]

	const toolResultCache = new Map<string, string>()

	while (true) {
		const stream = await client.chat.completions.create({
			model,
			messages,
			tools: allTools.length > 0 ? allTools : undefined,
			temperature: opts?.temperature,
			stream: true,
		}, { signal: opts?.signal })

		let content = ""
		const toolCalls: Record<number, { id: string; name: string; arguments: string }> = {}

		for await (const chunk of stream) {
			const delta = chunk.choices[0]?.delta
			if (!delta) continue
			if (delta.content) {
				content += delta.content
				yield { kind: "token", text: delta.content }
			}
			if (delta.tool_calls) {
				for (const tc of delta.tool_calls) {
					if (!toolCalls[tc.index]) toolCalls[tc.index] = { id: "", name: "", arguments: "" }
					if (tc.id)                    toolCalls[tc.index].id        = tc.id
					if (tc.function?.name)        toolCalls[tc.index].name     += tc.function.name
					if (tc.function?.arguments)   toolCalls[tc.index].arguments += tc.function.arguments
				}
			}
		}

		const callList = Object.values(toolCalls)
		if (callList.length === 0) {
			yield { kind: "done", result: content }
			return
		}

		messages.push({
			role: "assistant",
			content: content || null,
			tool_calls: callList.map(tc => ({
				id: tc.id, type: "function" as const,
				function: { name: tc.name, arguments: tc.arguments },
			})),
		} as OpenAI.Chat.ChatCompletionMessageParam)

		for (const tc of callList) {
			let args: Record<string, unknown> = {}
			let argParseError: string | null = null
			try { args = JSON.parse(tc.arguments || "{}") } catch (e: any) { argParseError = e.message }
			const rawArgs = argParseError
				? `[raw — JSON parse failed: ${argParseError}]\n${tc.arguments}`
				: JSON.stringify(args, null, 2)
			yield { kind: "tool-call", name: tc.name, args: rawArgs }
			const cacheKey = `${tc.name}\0${tc.arguments}`
			let toolResult: string
			const cached = toolResultCache.get(cacheKey)
			if (cached !== undefined) {
				toolResult = cached
				yield { kind: "tool-result", name: tc.name, result: `[deduplicated]\n${toolResult}` }
			} else {
				try {
					toolResult = (await callBuiltinTool(tc.name, args, opts?.toolCtx)) ?? (await callMCPTool(mcpHandles, tc.name, args))
				} catch (err: any) {
					toolResult = `Error running tool "${tc.name}": ${err.message}`
				}
				toolResultCache.set(cacheKey, toolResult)
				yield { kind: "tool-result", name: tc.name, result: toolResult }
			}
			messages.push({ role: "tool", tool_call_id: tc.id, content: toolResult })
		}
	}
}

const HR = "─".repeat(60)

// Helper: stream an LLM call and yield node:token events; returns the full result.
async function* yieldTokens(
	id: string,
	client: OpenAI,
	model: string,
	prompt: string,
	mcpHandles: MCPClientHandle[],
	opts?: { systemPrompt?: string; temperature?: number; signal?: AbortSignal; toolCtx?: ToolContext }
): AsyncGenerator<ExecutionEvent, string> {
	const tok = (text: string) => ({ type: "node:token" as const, id, text })

	if (opts?.systemPrompt) {
		yield tok(`${HR}\n[SYSTEM]\n${opts.systemPrompt}\n`)
	}
	yield tok(`${HR}\n[PROMPT]\n${prompt}\n${HR}\n[RESPONSE]\n`)

	let result = ""
	let turn = 0
	for await (const chunk of streamWithTools(client, model, prompt, mcpHandles, opts)) {
		if (chunk.kind === "token") {
			yield tok(chunk.text)
		} else if (chunk.kind === "tool-call") {
			yield tok(`\n${HR}\n[TOOL CALL] ${chunk.name}\n${chunk.args}\n`)
		} else if (chunk.kind === "tool-result") {
			turn++
			yield tok(`${HR}\n[TOOL RESULT] ${chunk.name}\n${chunk.result}\n${HR}\n[RESPONSE ${turn}]\n`)
		} else {
			result = chunk.result
		}
	}
	yield tok(`\n${HR}\n`)
	return result
}

// ── Recursive step executor ───────────────────────────────────────────────

async function* executeSteps(
	steps: FlowStep[],
	outputs: Map<string, string>,
	item: string | undefined,
	client: OpenAI,
	model: string,
	mcpHandles: MCPClientHandle[],
	signal?: AbortSignal,
): AsyncGenerator<ExecutionEvent, string> {
	let lastOutput = ""

	for (const step of steps) {
		if (signal?.aborted) return lastOutput

		yield { type: "node:start", id: step.id, label: step.label }

		try {
			if (step.type === "prompt") {
				const databases = step.config.databases ?? []
				const toolCtx: ToolContext = { allowedDatabases: databases }
				let systemPrompt: string | undefined
				if (databases.length > 0) {
					const defs = (await Promise.all(databases.map(getDatabase))).filter(Boolean) as Awaited<ReturnType<typeof getDatabase>>[]
					systemPrompt = buildSchemaContext(defs as NonNullable<typeof defs[number]>[])
				}
				const content = substitute(step.config.prompt, outputs, item)
				const gen = yieldTokens(step.id, client, model, content, mcpHandles, { systemPrompt, signal, toolCtx })
				let r = await gen.next()
				while (!r.done) { yield r.value; r = await gen.next() }
				const output = r.value
				outputs.set(step.id, output)
				lastOutput = output
				yield { type: "node:complete", id: step.id, label: step.label, output }

			} else if (step.type === "condition") {
				const q = substitute(step.config.question, outputs, item)
				const prompt = lastOutput
					? `Context:\n---\n${lastOutput}\n---\n\nAnswer with a single word, yes or no: ${q}`
					: `Answer with a single word, yes or no: ${q}`
				const gen = yieldTokens(step.id, client, model, prompt, mcpHandles, { signal })
				let r = await gen.next()
				while (!r.done) { yield r.value; r = await gen.next() }
				const branch = parseYesNoAnswer(r.value)
				const answer = branch === "true" ? "yes" : "no"
				outputs.set(step.id, answer)
				lastOutput = answer
				yield { type: "node:complete", id: step.id, label: step.label, output: answer }

				const branchSteps = branch === "true" ? step.yes : step.no
				const branchGen = executeSteps(branchSteps, outputs, item, client, model, mcpHandles, signal)
				let br = await branchGen.next()
				while (!br.done) { yield br.value; br = await branchGen.next() }
				if (br.value) lastOutput = br.value

			} else if (step.type === "magi") {
				const agent = await resolveAgent("magi")
				if (!agent) throw new Error("MAGI agent not found — check agents/magi.md")
				const databases = step.config.databases ?? []
				const toolCtx: ToolContext = { allowedDatabases: databases }
				let schemaContext = ""
				if (databases.length > 0) {
					const defs = (await Promise.all(databases.map(getDatabase))).filter(Boolean) as NonNullable<Awaited<ReturnType<typeof getDatabase>>>[]
					schemaContext = buildSchemaContext(defs)
				}
				const systemPrompt = [agent.systemPrompt, schemaContext].filter(Boolean).join("\n\n")
				const content = substitute(step.config.prompt, outputs, item)
				const gen = yieldTokens(step.id, client, model, content, mcpHandles, {
					systemPrompt: systemPrompt || undefined,
					temperature: agent.temperature,
					signal,
					toolCtx,
				})
				let r = await gen.next()
				while (!r.done) { yield r.value; r = await gen.next() }
				const output = r.value
				outputs.set(step.id, output)
				lastOutput = output
				yield { type: "magi:output", id: step.id, label: step.label, output }
				yield { type: "node:complete", id: step.id, label: step.label, output }

			} else {
				const sourceOutput = outputs.get((step as Extract<FlowStep, { type: "loop" }>).config.stepId) ?? ""
				const items = parseItems(sourceOutput, step.config.parseAs)
				const iterationOutputs: string[] = []

				for (const loopItem of items) {
					if (signal?.aborted) break
					const iterOutputs = new Map(outputs)
					const gen = executeSteps(step.body, iterOutputs, loopItem, client, model, mcpHandles, signal)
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
			if (signal?.aborted) return lastOutput
			yield { type: "node:error", id: step.id, label: step.label, error: err.message }
			return lastOutput
		}
	}

	return lastOutput
}

// ── Public entry point ────────────────────────────────────────────────────

export async function* executeWorkflow(
	workflow: Workflow,
	settings: Settings,
	signal?: AbortSignal,
): AsyncGenerator<ExecutionEvent> {
	const client = createLLMClient(settings.llmBaseUrl, settings.llmApiKey)
	const model = settings.defaultModel
	const mcpHandles = await connectAllMCPServers(settings.mcpServers ?? [])

	try {
		const outputs = new Map<string, string>()
		const gen = executeSteps(workflow.steps, outputs, undefined, client, model, mcpHandles, signal)
		let r = await gen.next()
		while (!r.done) { yield r.value; r = await gen.next() }
		yield { type: "done" }
	} finally {
		await disconnectAllMCPServers(mcpHandles)
	}
}
