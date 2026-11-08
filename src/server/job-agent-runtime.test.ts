import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createServer, type Server } from "node:http"
import type OpenAI from "openai"
import { expect, it } from "vitest"
import { modelTestClient } from "$lib/server/llm/http-test-support"
import { invokeNativeTool, acknowledgeNativeTool, stopToolJobs } from "$lib/server/tools/jobs/service"
import { llmString } from "$lib/server/llm/strings"
import { acquireMcpPool, shutdownPool, type MCPPoolLease } from "$lib/server/integrations/mcp-pool"
import { mcpGenerationIds } from "$lib/server/integrations/mcp-engine"
import type { ToolJob } from "$lib/server/tools/jobs/model"
import { CLARA_DIR } from "$lib/server/core/paths"

it("uses the selected model through the real native loop and Go child execution", async () => {
	const directory = mkdtempSync(join(tmpdir(), "clara-selected-agent-"))
	const path = join(directory, "original.txt")
	writeFileSync(path, "Original α🐾")
	mkdirSync(join(CLARA_DIR, "agents"), { recursive: true })
	writeFileSync(
		join(CLARA_DIR, "agents/selected-model-fixture.md"),
		"---\nname: Selected model fixture\ntemperature: 0.4\n---\nSelected agent instructions.",
	)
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
	const abort = new AbortController()
	const request = {
		name: job.name,
		callId: job.callId,
		owner: job.owner,
		args: {
			agent: "selected-model-fixture",
			prompt: "Read the original file once and answer.",
			system_prompt: "Selected agent instructions.",
			reasoning_effort: "selected-effort",
		},
		resources: [],
		dependencies: [],
		signal: abort.signal,
		toolContext: {
			playbookId: "selected-playbook",
			playbookRunId: "selected-playbook-run",
			agentRunner: true,
			agentRuntime: {
				client,
				model: "selected-model",
				mcpHandles: [],
				playbookCwd: directory,
				reasoningSettings: { reasoningLevels: ["selected-effort"] },
			},
			permissionScope: { profile: "playbooks", settings: {} },
		},
	}
	let accepted = false
	try {
		const reply = await invokeNativeTool(request)
		accepted = true
		expect(reply).toBe(
			llmString("tool_results.subagent.summary", {
				count: 1,
				tools: "read_file",
				result: "Selected model read the original α🐾.",
			}),
		)
		expect(requests).toHaveLength(2)
		for (const sent of requests) {
			expect(sent.model).toBe("selected-model")
			expect(sent.temperature).toBe(0.4)
			expect(sent).toHaveProperty("reasoning_effort", "selected-effort")
			expect(JSON.stringify(sent.messages)).toContain("Selected agent instructions.")
		}
		expect(JSON.stringify(requests[1].messages)).toContain("Original α🐾")
		expect(readFileSync(path, "utf8")).toBe("Original α🐾")
		expect(await invokeNativeTool(request)).toEqual(reply)
		expect(requests).toHaveLength(2)
	} finally {
		abort.abort()
		if (accepted) await acknowledgeNativeTool(job)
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
	const abort = new AbortController()
	let accepted = false
	let publication: Pick<ToolJob, "name" | "callId" | "owner"> | undefined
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
		const context = {
			playbookId: "selected-mcp-playbook",
			agentRunner: true,
			agentRuntime: {
				client,
				model: "original-selected-model",
				mcpHandles: [selected],
				playbookCwd: directory,
			},
			permissionScope: { profile: "playbooks", settings: {} },
		}
		const job = {
			id: "selected-mcp-job",
			name: "spawn_clara_agent",
			callId: "selected-mcp-call",
			owner: { userId: "user-1", runId: "selected-mcp-run", profile: "playbooks", workspace: directory },
		} as ToolJob
		publication = job
		const request = {
			name: job.name,
			args: { prompt: "Call the selected echo tool and answer." },
			callId: job.callId,
			owner: job.owner,
			resources: [],
			dependencies: [],
			toolContext: context,
			signal: abort.signal,
		}
		const pending = invokeNativeTool(request).then(
			(value) => ({ value }),
			(error: unknown) => ({ error }),
		)
		await expect.poll(() => requests.length, { timeout: 10000 }).toBe(1)
		await source.release()
		expect(mcpGenerationIds().has(selected.generation!)).toBe(true)
		release()
		const reply = await pending
		accepted = true
		expect(reply).toEqual({
			value: llmString("tool_results.subagent.summary", {
				count: 1,
				tools: "mcp__fixture__echo",
				result: "Original selected agent answer.",
			}),
		})
		expect(requests).toHaveLength(2)
		expect(JSON.stringify(requests[1].messages)).toContain("Original selected MCP result α🐾")
		expect(original.calls()).toBe(1)
		expect(replacement.calls()).toBe(0)
		expect(await invokeNativeTool(request)).toEqual("value" in reply ? reply.value : undefined)
		expect(requests).toHaveLength(2)
		expect(original.calls()).toBe(1)
		expect(mcpGenerationIds().has(selected.generation!)).toBe(true)
		await acknowledgeNativeTool(job)
		accepted = false
		await expect.poll(() => mcpGenerationIds().has(selected.generation!), { timeout: 10000 }).toBe(false)
	} finally {
		release()
		abort.abort()
		if (accepted && publication) await acknowledgeNativeTool(publication)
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
