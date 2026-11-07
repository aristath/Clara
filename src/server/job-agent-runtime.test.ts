import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { randomUUID } from "node:crypto"
import { createServer, type Server } from "node:http"
import type OpenAI from "openai"
import { expect, it } from "vitest"
import { modelTestClient } from "$lib/server/llm/http-test-support"
import { jobProviderEffect } from "./job-effects"
import { decodeGoValues } from "$lib/server/core/go-values"
import { stopToolJobs } from "$lib/server/tools/jobs/service"
import { acquireMcpPool, shutdownPool, type MCPPoolLease } from "$lib/server/integrations/mcp-pool"
import { mcpGenerationIds } from "$lib/server/integrations/mcp-engine"
import type { PlaybookAgentEffect } from "./tool-agent-effect"
import type { ToolJob } from "$lib/server/tools/jobs/model"

it("uses the selected model through the real native loop and Go child execution", async () => {
	const directory = mkdtempSync(join(tmpdir(), "clara-selected-agent-"))
	const path = join(directory, "original.txt")
	writeFileSync(path, "Original α🐾")
	const requests: OpenAI.Chat.ChatCompletionCreateParamsStreaming[] = []
	const client = await modelTestClient((request) => {
		requests.push(request)
		const delta =
			requests.length === 1
				? {
						tool_calls: [
							{
								index: 0,
								id: "read-original",
								function: { name: "read_file", arguments: JSON.stringify({ path }) },
							},
						],
					}
				: { content: "Selected model read the original α🐾." }
		return {
			*[Symbol.asyncIterator]() {
				yield { choices: [{ delta }] }
			},
		}
	})
	const job = {
		id: "selected-agent-job",
		name: "spawn_clara_agent",
		callId: "selected-agent-call",
		owner: { userId: "user-1", runId: "selected-agent-run", profile: "playbooks", workspace: directory },
	} as ToolJob
	const effect: PlaybookAgentEffect & { kind: string } = {
		kind: "playbook-agent",
		prompt: "Read the original file once and answer.",
		systemPrompt: "Selected agent instructions.",
		temperature: 0.4,
		reasoningEffort: "selected-effort",
		context: {
			playbookId: "selected-playbook",
			playbookRunId: "selected-playbook-run",
			agentRuntime: { client, model: "selected-model", mcpHandles: [], playbookCwd: directory },
		},
		scope: { profile: "playbooks", settings: {} },
	}
	const request = { command: "start", id: randomUUID(), input: { operation: "tool-effect", job, effect } }
	let receipt: unknown
	try {
		await jobProviderEffect(request)
		let reply!: Record<string, unknown>
		await expect
			.poll(
				async () => {
					reply = decodeGoValues(await jobProviderEffect({ command: "status", id: request.id }))
					return reply.status
				},
				{ timeout: 10000 },
			)
			.toBe("done")
		receipt = reply.receipt
		expect(reply.failure).toBeUndefined()
		expect(reply.value).toEqual({ result: "Selected model read the original α🐾.", toolsSeen: ["read_file"] })
		expect(requests).toHaveLength(2)
		for (const sent of requests) {
			expect(sent.model).toBe("selected-model")
			expect(sent.temperature).toBe(0.4)
			expect(sent).toHaveProperty("reasoning_effort", "selected-effort")
			expect(JSON.stringify(sent.messages)).toContain("Selected agent instructions.")
		}
		expect(JSON.stringify(requests[1].messages)).toContain("Original α🐾")
		expect(readFileSync(path, "utf8")).toBe("Original α🐾")
		expect(decodeGoValues(await jobProviderEffect(request))).toEqual(reply)
		expect(requests).toHaveLength(2)
	} finally {
		await jobProviderEffect({ command: "cancel", id: request.id })
		if (receipt !== undefined) await jobProviderEffect({ command: "ack", id: request.id, receipt })
		await stopToolJobs()
		rmSync(directory, { recursive: true, force: true })
	}
}, 20000)

it("keeps the selected real MCP connection until the agent's outer publication acknowledgement", async () => {
	const directory = mkdtempSync(join(tmpdir(), "clara-agent-selected-mcp-"))
	const servers: Server[] = []
	async function endpoint(label: string) {
		let calls = 0
		const server = createServer((request, response) => {
			response.setHeader("content-type", "application/json")
			if (request.url === "/tools") {
				response.end(JSON.stringify({ tools: [{ name: "echo", inputSchema: { type: "object" } }] }))
			} else if (request.url === "/call") {
				calls++
				response.end(JSON.stringify({ content: [{ type: "text", text: label }] }))
			} else {
				response.statusCode = 404
				response.end("{}")
			}
		})
		servers.push(server)
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
		const address = server.address()
		if (!address || typeof address === "string") throw new Error("MCP fixture did not listen")
		return {
			config: { name: "fixture", transport: "http-adapter" as const, url: `http://127.0.0.1:${address.port}` },
			calls: () => calls,
		}
	}
	let source: MCPPoolLease | undefined, replacementSource: MCPPoolLease | undefined
	let release!: () => void
	const held = new Promise<void>((resolve) => {
		release = resolve
	})
	const id = randomUUID()
	let receipt: unknown
	try {
		const original = await endpoint("Original selected MCP result α🐾")
		const replacement = await endpoint("Wrong replacement result")
		source = await acquireMcpPool([original.config])
		const selected = source.handles()[0]
		replacementSource = await acquireMcpPool([replacement.config])
		const requests: OpenAI.Chat.ChatCompletionCreateParamsStreaming[] = []
		const client = await modelTestClient(async (request) => {
			requests.push(request)
			if (requests.length === 1) await held
			const delta =
				requests.length === 1
					? {
							tool_calls: [
								{
									index: 0,
									id: "original-mcp-call",
									function: { name: "mcp__fixture__echo", arguments: "{}" },
								},
							],
						}
					: { content: "Original selected agent answer." }
			return {
				*[Symbol.asyncIterator]() {
					yield { choices: [{ delta }] }
				},
			}
		})
		const effect: PlaybookAgentEffect & { kind: string } = {
			kind: "playbook-agent",
			prompt: "Call the selected echo tool and answer.",
			context: {
				playbookId: "selected-mcp-playbook",
				agentRuntime: {
					client,
					model: "original-selected-model",
					mcpHandles: [selected],
					playbookCwd: directory,
				},
			},
			scope: { profile: "playbooks", settings: {} },
		}
		const job = {
			id: "selected-mcp-job",
			name: "spawn_clara_agent",
			callId: "selected-mcp-call",
			owner: { userId: "user-1", runId: "selected-mcp-run", profile: "playbooks", workspace: directory },
		} as ToolJob
		const request = { command: "start", id, input: { operation: "tool-effect", job, effect } }
		await jobProviderEffect(request)
		await expect.poll(() => requests.length, { timeout: 10000 }).toBe(1)
		await source.release()
		expect(mcpGenerationIds().has(selected.generation!)).toBe(true)
		release()
		let reply!: Record<string, unknown>
		await expect
			.poll(
				async () => {
					reply = decodeGoValues(await jobProviderEffect({ command: "status", id }))
					return reply.status
				},
				{ timeout: 15000 },
			)
			.toBe("done")
		receipt = reply.receipt
		expect(reply.failure).toBeUndefined()
		expect(reply.value).toEqual({ result: "Original selected agent answer.", toolsSeen: ["mcp__fixture__echo"] })
		expect(requests).toHaveLength(2)
		expect(JSON.stringify(requests[1].messages)).toContain("Original selected MCP result α🐾")
		expect(original.calls()).toBe(1)
		expect(replacement.calls()).toBe(0)
		expect(decodeGoValues(await jobProviderEffect(request))).toEqual(reply)
		expect(requests).toHaveLength(2)
		expect(original.calls()).toBe(1)
		expect(mcpGenerationIds().has(selected.generation!)).toBe(true)
		await jobProviderEffect({ command: "ack", id, receipt })
		await expect.poll(() => mcpGenerationIds().has(selected.generation!), { timeout: 10000 }).toBe(false)
	} finally {
		release()
		await jobProviderEffect({ command: "cancel", id })
		if (receipt !== undefined) await jobProviderEffect({ command: "ack", id, receipt })
		await stopToolJobs()
		await source?.release()
		await replacementSource?.release()
		await shutdownPool()
		for (const server of servers) {
			server.closeAllConnections()
			await new Promise<void>((resolve) => server.close(() => resolve()))
		}
		rmSync(directory, { recursive: true, force: true })
	}
}, 30000)
