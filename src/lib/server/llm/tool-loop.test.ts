import { beforeEach, describe, expect, it, vi } from "vitest"
import { homedir } from "node:os"
import type OpenAI from "openai"
import { streamWithTools } from "./tool-loop"
import { LLMOutputLoopError } from "./repetition-guard"
import type { MCPPoolLease } from "../integrations/mcp-pool"
import { chatStore } from "../chat/file-store"
import { fixtureSession } from "../chat/file-test-support"

const callTool = vi.hoisted(() => vi.fn())
vi.mock("../integrations/mcp-engine", async (original) => ({
	...(await original<typeof import("../integrations/mcp-engine")>()),
	mcpQueryAsync: callTool,
}))
beforeEach(() => callTool.mockReset())

function emptyMcpLease(): MCPPoolLease {
	return {
		handles: () => [],
		states: () => [],
		ensureConnected: () => Promise.resolve(null),
		release: () => Promise.resolve(),
	}
}

function chunkStream(chunks: unknown[]) {
	return {
		*[Symbol.asyncIterator]() {
			for (const chunk of chunks) yield chunk
		},
	}
}

describe("streamWithTools", () => {
	it("refreshes taxonomy names after a real memory write without injecting vocabulary entries", async () => {
		const settingsModule = await import("../core/settings")
		const settings = {
			llmBaseUrl: "http://unused.invalid/v1",
			llmApiKey: "test",
			defaultModel: "test",
			contextSize: 0,
			workspace: "/tmp",
			mcpServers: [],
			memoryStore: { userId: "loop-vocabulary", collectionName: "test" },
		}
		const configured = vi.spyOn(settingsModule, "loadSettings").mockResolvedValue(settings)
		try {
			const requests: OpenAI.Chat.ChatCompletionCreateParamsStreaming[] = []
			const calls = [
				{ name: "tools_list", arguments: JSON.stringify({ group: "memory" }) },
				{
					name: "memory_create",
					arguments: JSON.stringify({
						content: "Test",
						title: "An account",
						metadata: { activities: "Private activity entry" },
					}),
				},
			]
			const create = vi.fn((request: OpenAI.Chat.ChatCompletionCreateParamsStreaming) => {
				const call = calls[requests.length]
				requests.push(structuredClone(request))
				return Promise.resolve(
					chunkStream([
						{
							choices: [
								{
									delta: call
										? {
												tool_calls: [
													{ index: 0, id: `memory-call-${requests.length}`, function: call },
												],
											}
										: { content: "Done." },
								},
							],
						},
					]),
				)
			})
			for await (const chunk of streamWithTools(
				{ chat: { completions: { create } } } as unknown as OpenAI,
				"model",
				"Save this account",
				[],
				{ contextWindow: 64000 },
			))
				void chunk
			expect(requests).toHaveLength(3)
			const taxonomy = (request: OpenAI.Chat.ChatCompletionCreateParamsStreaming) => {
				const state = request.messages.find(
					(message) =>
						"name" in message &&
						message.name === "clara_runtime" &&
						typeof message.content === "string" &&
						message.content.includes('"kind":"context_state"'),
				)
				return (JSON.parse((state!.content as string).split("\n")[1]) as { content: string }).content
			}
			expect(taxonomy(requests[0])).toContain('"names":[]')
			expect(taxonomy(requests[2])).toContain('"names":["activities"]')
			expect(taxonomy(requests[2])).not.toContain("Private activity entry")
		} finally {
			configured.mockRestore()
		}
	})
	it("data-only prompts advertise no tools and reject unsolicited tool execution", async () => {
		const { mkdtempSync, existsSync, rmSync } = await import("node:fs")
		const { tmpdir } = await import("node:os")
		const { join } = await import("node:path")
		const directory = mkdtempSync(join(tmpdir(), "clara-data-only-"))
		const path = join(directory, "must-not-write.txt")
		const requests: OpenAI.Chat.ChatCompletionCreateParamsStreaming[] = []
		const create = vi.fn((request: OpenAI.Chat.ChatCompletionCreateParamsStreaming) => {
			requests.push(request)
			return Promise.resolve(
				chunkStream([
					{
						choices: [
							{
								delta:
									requests.length === 1
										? {
												tool_calls: [
													{
														index: 0,
														id: "unwanted",
														function: {
															name: "write_file",
															arguments: JSON.stringify({
																path,
																content: "Unwanted side effect",
															}),
														},
													},
												],
											}
										: { content: '{"title":"A memory"}' },
							},
						],
					},
				]),
			)
		})
		try {
			for await (const chunk of streamWithTools(
				{ chat: { completions: { create } } } as unknown as OpenAI,
				"model",
				"Organize this account",
				[],
				{ useTools: false, contextWindow: 64000 },
			))
				void chunk
			expect(requests).toHaveLength(2)
			expect(requests.every((request) => request.tools === undefined)).toBe(true)
			expect(JSON.stringify(requests[1].messages)).toContain("Tools are disabled for this prompt")
			expect(existsSync(path)).toBe(false)
		} finally {
			rmSync(directory, { recursive: true, force: true })
		}
	})
	it.each(["low", "medium", "xhigh", "custom-effort", undefined])(
		"sends reasoning effort %s as a completion parameter",
		async (reasoningEffort) => {
			const create = vi.fn((_request: OpenAI.Chat.ChatCompletionCreateParamsStreaming) =>
				Promise.resolve(chunkStream([{ choices: [{ delta: { content: "Done." } }] }])),
			)
			for await (const _chunk of streamWithTools(
				{ chat: { completions: { create } } } as unknown as OpenAI,
				"model",
				"prompt",
				[],
				{ reasoningEffort, contextWindow: 64_000 },
			)) {
				void _chunk
			}
			const request = create.mock.calls[0][0]
			if (reasoningEffort) expect(request.reasoning_effort).toBe(reasoningEffort)
			else expect(request).not.toHaveProperty("reasoning_effort")
			expect(JSON.stringify(request.messages)).not.toContain("Run mode:")
		},
	)

	it("expires unused group schemas and retains a called tool for argument repair through the real loop", async () => {
		const requests: OpenAI.Chat.ChatCompletionCreateParamsStreaming[] = []
		const calls = [
			{ name: "tools_list", arguments: JSON.stringify({ group: "mcp:search" }) },
			{ name: "mcp__search__find_nebulas", arguments: "{" },
			{ name: "mcp__search__find_nebulas", arguments: JSON.stringify({ query: "Orion" }) },
		]
		const create = vi.fn((request: OpenAI.Chat.ChatCompletionCreateParamsStreaming) => {
			const call = calls[requests.length]
			requests.push(structuredClone(request))
			return Promise.resolve(
				chunkStream([
					{
						choices: [
							{
								delta: call
									? { tool_calls: [{ index: 0, id: `call-${requests.length}`, function: call }] }
									: { content: "Done." },
							},
						],
					},
				]),
			)
		})
		callTool.mockResolvedValue({ text: "Orion", isError: false, images: [] })
		const lease: MCPPoolLease = {
			...emptyMcpLease(),
			handles: () => [
				{
					name: "search",
					generation: "search",
					tools: [
						{
							name: "find_nebulas",
							description: "Find telescope nebulas",
							inputSchema: { type: "object", properties: { query: { type: "string" } } },
						},
						{
							name: "delete_nebulas",
							description: "Delete telescope nebulas",
							inputSchema: { type: "object", properties: {} },
						},
					],
				},
			],
		}
		for await (const _chunk of streamWithTools(
			{ chat: { completions: { create } } } as unknown as OpenAI,
			"model",
			"Find Orion",
			lease,
			{ contextWindow: 64_000 },
		)) {
			/* drain */
		}
		const toolNames = (request: OpenAI.Chat.ChatCompletionCreateParamsStreaming) =>
			request.tools?.flatMap((tool) => (tool.type === "function" ? [tool.function.name] : []))
		expect(requests).toHaveLength(4)
		expect(toolNames(requests[1])).toEqual([
			"tools_list",
			"mcp__search__find_nebulas",
			"mcp__search__delete_nebulas",
		])
		expect(toolNames(requests[2])).toEqual(["tools_list", "mcp__search__find_nebulas"])
		expect(toolNames(requests[3])).toEqual(["tools_list", "mcp__search__find_nebulas"])
		expect(callTool).toHaveBeenCalledOnce()
	})
	it("uses bounded durable output and a final request budget in the legacy adapter too", async () => {
		fixtureSession(chatStore(), "legacy-result-owner")
		const huge = "x".repeat(3_000_000)
		const requests: OpenAI.Chat.ChatCompletionCreateParamsStreaming[] = []
		const create = vi.fn((request: OpenAI.Chat.ChatCompletionCreateParamsStreaming) => {
			requests.push(structuredClone(request))
			return Promise.resolve(
				chunkStream([
					{
						choices: [
							{
								delta:
									requests.length === 1
										? {
												tool_calls: [
													{
														index: 0,
														id: "large-legacy-result",
														function: { name: "mcp__large__read", arguments: "{}" },
													},
												],
											}
										: { content: "Done." },
							},
						],
					},
				]),
			)
		})
		const client = { chat: { completions: { create } } } as unknown as OpenAI
		callTool.mockResolvedValue({ text: huge, isError: false, images: [] })
		const lease: MCPPoolLease = {
			handles: () => [
				{
					name: "large",
					transport: "stdio",
					generation: "large",
					tools: [{ name: "read", inputSchema: { type: "object", properties: {} } }],
				},
			],
			states: () => [],
			ensureConnected: () => Promise.resolve(null),
			release: () => Promise.resolve(),
		}
		for await (const _chunk of streamWithTools(client, "model", "Read the saved data", lease, {
			contextWindow: 64_000,
			toolCtx: { sessionId: "legacy-result-owner" },
		})) {
			/* drain */
		}
		expect(callTool).toHaveBeenCalledOnce()
		expect(requests).toHaveLength(2)
		expect(JSON.stringify(requests[1].messages)).not.toContain(huge)
		expect(JSON.stringify(requests[1].messages)).toContain("read_tool_result(result_id=")
		expect(JSON.stringify(requests[1].messages)).not.toContain("job:")
		const observations = requests[1].messages.filter((message) => message.role !== "system")
		expect(Buffer.byteLength(JSON.stringify(observations))).toBeLessThan(12_000)
		expect(requests[1].max_tokens).toBe(16_000)
	})
	it("does not add a changing clock to tool and playbook system context", async () => {
		const create = vi.fn((_request: OpenAI.Chat.ChatCompletionCreateParamsStreaming) =>
			Promise.resolve(chunkStream([{ choices: [{ delta: { content: "Done." } }] }])),
		)
		const client = {
			chat: { completions: { create } },
		} as unknown as OpenAI

		vi.useFakeTimers()
		vi.setSystemTime(new Date(2026, 5, 22, 9, 8, 7))
		try {
			for await (const _chunk of streamWithTools(client, "model", "prompt", emptyMcpLease())) {
				// Drain the generator.
			}
		} finally {
			vi.useRealTimers()
		}

		const request = (create.mock.calls[0] as unknown[])?.[0] as OpenAI.Chat.ChatCompletionCreateParamsStreaming
		const system = request.messages[0]?.content
		expect(system).not.toContain("2026-06-22 09:08:07")
		expect(system).not.toContain("Today's date and time is")
	})

	it("reveals and executes an MCP tool through the real agent loop", async () => {
		let call = 0
		const requests: OpenAI.Chat.ChatCompletionCreateParamsStreaming[] = []
		const create = vi.fn((request: OpenAI.Chat.ChatCompletionCreateParamsStreaming) => {
			requests.push(request)
			call++
			if (call === 1) {
				return Promise.resolve(
					chunkStream([
						{
							choices: [
								{
									delta: {
										tool_calls: [
											{
												index: 0,
												id: "reveal-1",
												function: {
													name: "tools_list",
													arguments: '{"group":"mcp:search"}',
												},
											},
										],
									},
								},
							],
						},
					]),
				)
			}
			if (call === 2) {
				return Promise.resolve(
					chunkStream([
						{
							choices: [
								{
									delta: {
										tool_calls: [
											{
												index: 0,
												id: "search-1",
												function: {
													name: "mcp__search__web_search",
													arguments: '{"query":"Clara"}',
												},
											},
										],
									},
								},
							],
						},
					]),
				)
			}
			return Promise.resolve(chunkStream([{ choices: [{ delta: { content: "Found it." } }] }]))
		})
		callTool.mockResolvedValue({ text: "search result", isError: false, images: [] })
		const mcpLease: MCPPoolLease = {
			handles: () => [
				{
					name: "search",
					transport: "stdio",
					generation: "search",
					tools: [{ name: "web_search", inputSchema: { type: "object", properties: {} } }],
				},
			],
			states: () => [{ name: "search", status: "available" }],
			ensureConnected: () => Promise.resolve(null),
			release: () => Promise.resolve(),
		}
		const client = { chat: { completions: { create } } } as unknown as OpenAI
		const chunks = []

		for await (const chunk of streamWithTools(client, "model", "Search", mcpLease, {
			mcpServers: [{ name: "search", command: "server" }],
			maxToolRounds: 3,
		})) {
			chunks.push(chunk)
		}

		const toolNames = (request: OpenAI.Chat.ChatCompletionCreateParamsStreaming) =>
			request.tools?.flatMap((tool) => (tool.type === "function" ? [tool.function.name] : [])) ?? []
		expect(toolNames(requests[0])).toEqual(["tools_list"])
		expect(toolNames(requests[1])).toContain("mcp__search__web_search")
		expect(requests.every((request) => request.parallel_tool_calls === false)).toBe(true)
		expect(callTool.mock.calls[0].slice(0, 2)).toEqual([
			"call",
			{ generation: "search", name: "web_search", args: { query: "Clara" } },
		])
		expect(chunks.at(-1)).toEqual({ kind: "done", result: "Found it." })
	})

	it("adds playbook working-directory guidance only for playbook runs", async () => {
		const create = vi.fn((_request: OpenAI.Chat.ChatCompletionCreateParamsStreaming) =>
			Promise.resolve(chunkStream([{ choices: [{ delta: { content: "Done." } }] }])),
		)
		const client = {
			chat: { completions: { create } },
		} as unknown as OpenAI

		for await (const _chunk of streamWithTools(client, "model", "prompt", [], { playbookId: "demo-task" })) {
			// Drain the generator.
		}

		const request = (create.mock.calls[0] as unknown[])?.[0] as OpenAI.Chat.ChatCompletionCreateParamsStreaming
		const system = request.messages[0]?.content
		expect(system).toContain("PLAYBOOK_CWD")
		expect(system).toContain("Playbook_CWD()")
		expect(system).toContain(`${homedir()}/.clara/playbooks/artifacts/demo-task`)
	})

	it("does not advertise playbook working-directory paths outside task runs", async () => {
		const create = vi.fn((_request: OpenAI.Chat.ChatCompletionCreateParamsStreaming) =>
			Promise.resolve(chunkStream([{ choices: [{ delta: { content: "Done." } }] }])),
		)
		const client = {
			chat: { completions: { create } },
		} as unknown as OpenAI

		for await (const _chunk of streamWithTools(client, "model", "prompt", [])) {
			// Drain the generator.
		}

		const request = (create.mock.calls[0] as unknown[])?.[0] as OpenAI.Chat.ChatCompletionCreateParamsStreaming
		const system = request.messages[0]?.content
		expect(system).not.toContain("Playbook_CWD()")
	})

	it("stops runaway tool loops", async () => {
		let call = 0
		const create = vi.fn(() => {
			call++
			return Promise.resolve(
				chunkStream([
					{
						choices: [
							{
								delta: {
									tool_calls: [
										{
											index: 0,
											id: `call-${call}`,
											function: { name: "missing_tool", arguments: "{}" },
										},
									],
								},
							},
						],
					},
				]),
			)
		})
		const client = {
			chat: { completions: { create } },
		} as unknown as OpenAI

		await expect(async () => {
			for await (const _chunk of streamWithTools(client, "model", "Use tools forever", emptyMcpLease(), {
				maxToolRounds: 2,
			})) {
				// Drain the generator.
			}
		}).rejects.toThrow("LLM tool loop exceeded 2 rounds")
		expect(create).toHaveBeenCalledTimes(3)
	})

	it("allows final answers after tool use within the round limit", async () => {
		let call = 0
		const create = vi.fn(() => {
			call++
			if (call === 1) {
				return Promise.resolve(
					chunkStream([
						{
							choices: [
								{
									delta: {
										tool_calls: [
											{
												index: 0,
												id: "call-1",
												function: { name: "missing_tool", arguments: "{}" },
											},
										],
									},
								},
							],
						},
					]),
				)
			}
			return Promise.resolve(chunkStream([{ choices: [{ delta: { content: "Done." } }] }]))
		})
		const client = {
			chat: { completions: { create } },
		} as unknown as OpenAI

		const chunks = []
		for await (const chunk of streamWithTools(client, "model", "Use one tool", emptyMcpLease(), {
			maxToolRounds: 2,
		})) {
			chunks.push(chunk)
		}

		expect(chunks.at(-1)).toEqual({ kind: "done", result: "Done." })
		expect(create).toHaveBeenCalledTimes(2)
	})

	it("heals exact repeated content loops by reissuing", async () => {
		let call = 0
		const create = vi.fn(() => {
			call++
			return Promise.resolve(
				call === 1
					? chunkStream([{ choices: [{ delta: { content: "abcabcabc" } }] }])
					: chunkStream([{ choices: [{ delta: { content: "Recovered." } }] }]),
			)
		})
		const client = {
			chat: { completions: { create } },
		} as unknown as OpenAI

		const chunks = []
		for await (const chunk of streamWithTools(client, "model", "loop", emptyMcpLease(), {
			loopGuard: { repeats: 3, checkIntervalMs: 0 },
		})) {
			chunks.push(chunk)
		}

		expect(chunks.at(-1)).toEqual({ kind: "done", result: "Recovered." })
		expect(create).toHaveBeenCalledTimes(2)
	})

	it("reports exact repeated reasoning loops even when reasoning is not emitted as task output", async () => {
		const create = vi.fn(() =>
			Promise.resolve(chunkStream([{ choices: [{ delta: { reasoning_content: "think-think-think-" } }] }])),
		)
		const client = {
			chat: { completions: { create } },
		} as unknown as OpenAI

		await expect(async () => {
			for await (const _chunk of streamWithTools(client, "model", "loop", emptyMcpLease(), {
				loopGuard: { repeats: 3, checkIntervalMs: 0 },
				loopProtection: { maxRetries: 1 },
			})) {
				// Drain the generator.
			}
		}).rejects.toBeInstanceOf(LLMOutputLoopError)
		expect(create).toHaveBeenCalledTimes(2)
	})

	it("rethrows a backend error instead of recovering tool calls from its text", async () => {
		// Tool-call parsing is the backend's job (native tool_calls via jinja);
		// there is deliberately no app-side recovery, so a stream error always
		// surfaces rather than being mined for <tool_call> text.
		const create = vi.fn(() =>
			Promise.resolve({
				[Symbol.asyncIterator]() {
					return {
						next: () =>
							Promise.reject(
								new Error(
									'Failed to parse input at pos 12: <tool_call><function=missing_tool>{"x":1}</function></tool_call>',
								),
							),
					}
				},
			}),
		)
		const client = {
			chat: { completions: { create } },
		} as unknown as OpenAI

		await expect(async () => {
			for await (const _chunk of streamWithTools(client, "model", "prompt", emptyMcpLease())) {
				// Drain the generator.
			}
		}).rejects.toThrow("Failed to parse input")
		expect(create).toHaveBeenCalledTimes(1)
	})

	it("rethrows a backend error that carries no recoverable tool call", async () => {
		const client = {
			chat: {
				completions: {
					create: vi.fn(() =>
						Promise.resolve({
							[Symbol.asyncIterator]() {
								return {
									next: () => Promise.reject(new Error("Failed to parse input at pos 3: garbage")),
								}
							},
						}),
					),
				},
			},
		} as unknown as OpenAI

		await expect(async () => {
			for await (const _chunk of streamWithTools(client, "model", "prompt", emptyMcpLease())) {
				// Drain the generator.
			}
		}).rejects.toThrow("Failed to parse input")
	})
})
