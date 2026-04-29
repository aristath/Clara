import type { Workflow, WorkflowNode, WorkflowEdge, PromptNodeConfig, ConditionNodeConfig, LoopNodeConfig } from "$lib/types/workflow"
import type { Settings } from "./settings"
import { createLLMClient } from "./llm"
import { connectAllMCPServers, disconnectAllMCPServers, toOpenAITools, callMCPTool, type MCPClientHandle } from "./mcp"
import { getBuiltinToolDefinitions, callBuiltinTool } from "./tools"
import type OpenAI from "openai"

export type ExecutionEvent =
	| { type: "node:start";    id: string; label: string }
	| { type: "node:complete"; id: string; label: string; output: string }
	| { type: "node:skip";     id: string; label: string }
	| { type: "node:error";    id: string; label: string; error: string }
	| { type: "done" }

type NodeStatus = "pending" | "running" | "completed" | "skipped" | "error"
type EdgeStatus = "pending" | "active" | "skipped"

// ── Shared graph helpers ───────────────────────────────────────────────────

function inEdges(nodeId: string, edges: WorkflowEdge[]) {
	return edges.filter((e) => e.target === nodeId)
}

function outEdges(nodeId: string, edges: WorkflowEdge[]) {
	return edges.filter((e) => e.source === nodeId)
}

function readyNodes(
	nodes: WorkflowNode[],
	edges: WorkflowEdge[],
	nodeStatus: Map<string, NodeStatus>,
	edgeStatus: Map<string, EdgeStatus>,
): WorkflowNode[] {
	return nodes.filter((n) => {
		if (nodeStatus.get(n.id) !== "pending") return false
		const inc = inEdges(n.id, edges)
		return inc.length === 0 || inc.every((e) => edgeStatus.get(e.id) === "active" || edgeStatus.get(e.id) === "skipped")
	})
}

function allIncomingSkipped(nodeId: string, edges: WorkflowEdge[], edgeStatus: Map<string, EdgeStatus>): boolean {
	const inc = inEdges(nodeId, edges)
	return inc.length > 0 && inc.every((e) => edgeStatus.get(e.id) === "skipped")
}

// ── Template substitution ─────────────────────────────────────────────────

function substitute(template: string, outputs: Map<string, string>, item?: string): string {
	let result = template.replace(/\{\{([\w-]+)\.output\}\}/g, (_, id) =>
		outputs.has(id) ? outputs.get(id)! : `{{${id}.output}}`
	)
	if (item !== undefined) {
		result = result.replace(/\{\{item\}\}/g, item)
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
	mcpHandles: MCPClientHandle[]
): Promise<string> {
	const allTools = [...getBuiltinToolDefinitions(), ...toOpenAITools(mcpHandles)]
	const messages: OpenAI.Chat.ChatCompletionMessageParam[] = [
		{ role: "user", content: userContent },
	]

	while (true) {
		const res = await client.chat.completions.create({
			model,
			messages,
			tools: allTools.length > 0 ? allTools : undefined,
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

// ── Loop body executor ────────────────────────────────────────────────────

async function* executeBody(
	nodes: WorkflowNode[],
	edges: WorkflowEdge[],
	outerOutputs: Map<string, string>,
	item: string,
	client: OpenAI,
	model: string,
	mcpHandles: MCPClientHandle[],
): AsyncGenerator<ExecutionEvent, string> {
	const ns = new Map<string, NodeStatus>(nodes.map((n) => [n.id, "pending"]))
	const es = new Map<string, EdgeStatus>(edges.map((e) => [e.id, "pending"]))
	const bo = new Map<string, string>()

	let lastOutput = ""

	while (true) {
		const batch = readyNodes(nodes, edges, ns, es)
		if (batch.length === 0) break

		for (const node of batch) {
			ns.set(node.id, "running")

			if (allIncomingSkipped(node.id, edges, es)) {
				ns.set(node.id, "skipped")
				outEdges(node.id, edges).forEach((e) => es.set(e.id, "skipped"))
				yield { type: "node:skip", id: node.id, label: node.label }
				continue
			}

			yield { type: "node:start", id: node.id, label: node.label }

			try {
				if (node.type === "prompt") {
					const { prompt } = node.config as PromptNodeConfig
					const merged = new Map([...outerOutputs, ...bo])
					const content = substitute(prompt, merged, item)
					const output = await runWithTools(client, model, content, mcpHandles)
					ns.set(node.id, "completed")
					bo.set(node.id, output)
					outEdges(node.id, edges).forEach((e) => es.set(e.id, "active"))
					lastOutput = output
					yield { type: "node:complete", id: node.id, label: node.label, output }
				} else if (node.type === "condition") {
					const merged = new Map([...outerOutputs, ...bo])
					const { question } = node.config as ConditionNodeConfig
					const context = inEdges(node.id, edges)
						.map((e) => merged.get(e.source) ?? "")
						.filter(Boolean)
						.join("\n\n")
					const q = substitute(question, merged, item)
					const prompt = context
						? `Context:\n---\n${context}\n---\n\nAnswer with a single word, yes or no: ${q}`
						: `Answer with a single word, yes or no: ${q}`
					const branch = parseYesNoAnswer(await runWithTools(client, model, prompt, mcpHandles))
					ns.set(node.id, "completed")
					bo.set(node.id, branch === "true" ? "yes" : "no")
					outEdges(node.id, edges).forEach((e) =>
						es.set(e.id, e.sourceHandle === branch ? "active" : "skipped")
					)
					lastOutput = branch === "true" ? "yes" : "no"
					yield { type: "node:complete", id: node.id, label: node.label, output: lastOutput }
				} else {
					const merged = new Map([...outerOutputs, ...bo])
					const config = node.config as LoopNodeConfig
					const sourceOutput = merged.get(config.stepId) ?? ""
					const items = parseItems(sourceOutput, config.parseAs)
					const iterationOutputs: string[] = []

					for (const loopItem of items) {
						const gen = executeBody(config.body.nodes, config.body.edges, merged, loopItem, client, model, mcpHandles)
						let step = await gen.next()
						while (!step.done) {
							yield step.value
							step = await gen.next()
						}
						iterationOutputs.push(step.value)
					}

					lastOutput = iterationOutputs.join("\n\n---\n\n")
					ns.set(node.id, "completed")
					bo.set(node.id, lastOutput)
					outEdges(node.id, edges).forEach((e) => es.set(e.id, "active"))
					yield {
						type: "node:complete",
						id: node.id,
						label: node.label,
						output: `Completed ${items.length} iteration${items.length !== 1 ? "s" : ""}`,
					}
				}
			} catch (err: any) {
				ns.set(node.id, "error")
				outEdges(node.id, edges).forEach((e) => es.set(e.id, "skipped"))
				lastOutput = ""
				yield { type: "node:error", id: node.id, label: node.label, error: err.message }
			}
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
		yield* executeWorkflowInner(workflow, settings, client, model, mcpHandles)
	} finally {
		await disconnectAllMCPServers(mcpHandles)
	}
}

async function* executeWorkflowInner(
	workflow: Workflow,
	_settings: Settings,
	client: OpenAI,
	model: string,
	mcpHandles: MCPClientHandle[],
): AsyncGenerator<ExecutionEvent> {
	const nodeStatus = new Map<string, NodeStatus>(workflow.nodes.map((n) => [n.id, "pending"]))
	const edgeStatus = new Map<string, EdgeStatus>(workflow.edges.map((e) => [e.id, "pending"]))
	const outputs    = new Map<string, string>()

	function activateOutgoing(nodeId: string) {
		outEdges(nodeId, workflow.edges).forEach((e) => edgeStatus.set(e.id, "active"))
	}

	function skipOutgoing(nodeId: string) {
		outEdges(nodeId, workflow.edges).forEach((e) => edgeStatus.set(e.id, "skipped"))
	}

	async function runPrompt(node: WorkflowNode): Promise<string> {
		const { prompt } = node.config as PromptNodeConfig
		return runWithTools(client, model, substitute(prompt, outputs), mcpHandles)
	}

	async function runCondition(node: WorkflowNode): Promise<"true" | "false"> {
		const { question } = node.config as ConditionNodeConfig
		const context = inEdges(node.id, workflow.edges)
			.map((e) => outputs.get(e.source) ?? "")
			.filter(Boolean)
			.join("\n\n")
		const q = substitute(question, outputs)
		const prompt = context
			? `Context:\n---\n${context}\n---\n\nAnswer with a single word, yes or no: ${q}`
			: `Answer with a single word, yes or no: ${q}`
		return parseYesNoAnswer(await runWithTools(client, model, prompt, mcpHandles))
	}

	while (true) {
		const batch = readyNodes(workflow.nodes, workflow.edges, nodeStatus, edgeStatus)
		if (batch.length === 0) break

		const hasLoop = batch.some((n) => n.type === "loop")

		if (hasLoop) {
			for (const node of batch) {
				nodeStatus.set(node.id, "running")

				if (allIncomingSkipped(node.id, workflow.edges, edgeStatus)) {
					nodeStatus.set(node.id, "skipped")
					skipOutgoing(node.id)
					yield { type: "node:skip", id: node.id, label: node.label }
					continue
				}

				yield { type: "node:start", id: node.id, label: node.label }

				try {
					if (node.type === "prompt") {
						const output = await runPrompt(node)
						nodeStatus.set(node.id, "completed")
						outputs.set(node.id, output)
						activateOutgoing(node.id)
						yield { type: "node:complete", id: node.id, label: node.label, output }

					} else if (node.type === "condition") {
						const branch = await runCondition(node)
						nodeStatus.set(node.id, "completed")
						outputs.set(node.id, branch === "true" ? "yes" : "no")
						outEdges(node.id, workflow.edges).forEach((e) =>
							edgeStatus.set(e.id, e.sourceHandle === branch ? "active" : "skipped")
						)
						yield { type: "node:complete", id: node.id, label: node.label, output: branch === "true" ? "yes" : "no" }

					} else if (node.type === "loop") {
						const config = node.config as LoopNodeConfig
						const sourceOutput = outputs.get(config.stepId) ?? ""
						const items = parseItems(sourceOutput, config.parseAs)

						const iterationOutputs: string[] = []

						for (const item of items) {
							// Consume the generator using the iterator protocol to capture its return value
							const gen = executeBody(config.body.nodes, config.body.edges, outputs, item, client, model, mcpHandles)
							let step = await gen.next()
							while (!step.done) {
								yield step.value
								step = await gen.next()
							}
							iterationOutputs.push(step.value) // generator return value = lastOutput
						}

						nodeStatus.set(node.id, "completed")
						outputs.set(node.id, iterationOutputs.join("\n\n---\n\n"))
						activateOutgoing(node.id)
						yield { type: "node:complete", id: node.id, label: node.label, output: `Completed ${items.length} iteration${items.length !== 1 ? "s" : ""}` }
					}
				} catch (err: any) {
					nodeStatus.set(node.id, "error")
					skipOutgoing(node.id)
					yield { type: "node:error", id: node.id, label: node.label, error: err.message }
				}
			}

		} else {
			batch.forEach((n) => nodeStatus.set(n.id, "running"))

			for (const n of batch) {
				if (!allIncomingSkipped(n.id, workflow.edges, edgeStatus)) {
					yield { type: "node:start", id: n.id, label: n.label }
				}
			}

			type BatchResult =
				| { node: WorkflowNode; type: "skip" }
				| { node: WorkflowNode; type: "complete"; output: string }
				| { node: WorkflowNode; type: "condition"; branch: "true" | "false" }
				| { node: WorkflowNode; type: "error"; error: string }

			const results: BatchResult[] = await Promise.all(
				batch.map(async (node): Promise<BatchResult> => {
					if (allIncomingSkipped(node.id, workflow.edges, edgeStatus)) return { node, type: "skip" }
					try {
						if (node.type === "prompt") {
							const output = await runPrompt(node)
							return { node, type: "complete", output }
						}
						if (node.type === "condition") {
							const branch = await runCondition(node)
							return { node, type: "condition", branch }
						}
						return { node, type: "skip" }
					} catch (err: any) {
						return { node, type: "error", error: err.message }
					}
				})
			)

			for (const r of results) {
				const { node } = r
				switch (r.type) {
					case "skip":
						nodeStatus.set(node.id, "skipped")
						skipOutgoing(node.id)
						yield { type: "node:skip", id: node.id, label: node.label }
						break

					case "complete":
						nodeStatus.set(node.id, "completed")
						outputs.set(node.id, r.output)
						activateOutgoing(node.id)
						yield { type: "node:complete", id: node.id, label: node.label, output: r.output }
						break

					case "condition":
						nodeStatus.set(node.id, "completed")
						outputs.set(node.id, r.branch === "true" ? "yes" : "no")
						outEdges(node.id, workflow.edges).forEach((e) =>
							edgeStatus.set(e.id, e.sourceHandle === r.branch ? "active" : "skipped")
						)
						yield { type: "node:complete", id: node.id, label: node.label, output: r.branch === "true" ? "yes" : "no" }
						break

					case "error":
						nodeStatus.set(node.id, "error")
						skipOutgoing(node.id)
						yield { type: "node:error", id: node.id, label: node.label, error: r.error }
						break
				}
			}
		}
	}

	yield { type: "done" }
}
