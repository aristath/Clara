import { beforeEach, afterEach, expect, it, vi } from "vitest"
import type OpenAI from "openai"
import type { Settings } from "@clara/shared"
import { memoryAgent, memoryWasPublished, type MemoryPublisher, type MemoryAgentState } from "./agent"
import { runAgentJob } from "../tools/workflows/runtime"
import { getBuiltinToolDefinitions } from "../tools/registry"

const mock = vi.hoisted(() => ({ create: vi.fn() }))
vi.mock("../integrations/llm", () => ({
	createLLMClient: () => ({ baseURL: "http://fixture/v1", apiKey: "test", priority: "normal" }),
	createChatCompletion: (_client: unknown, ...args: unknown[]) => mock.create(...args) as unknown,
	fetchModelContextWindow: () => Promise.resolve(262144),
}))
vi.mock("../tools/workflows/runtime", () => ({ runAgentJob: vi.fn() }))
const settings = {
	defaultModel: "model",
	llmBaseUrl: "http://model.test/v1",
	llmApiKey: "local",
	contextSize: 4096,
	workspace: "/tmp",
	mcpServers: [],
} as Settings
const memory = (text: string) => ({
	title: "Garden",
	subject: "Garden",
	aliases: [],
	replaces: ["garden"],
	text,
	taxonomies: { memory_type: [{ type: "text", text: "reference" }], topics: [{ type: "text", text: "garden" }] },
})
const proposal = (text: string) => ({
	discard: [],
	memories: [memory(text)],
	needs_context: [],
	rationale: "Keep the garden account coherent.",
})
const toolReply = (name: string, args: object, id = "call") => ({
	choices: [
		{
			finish_reason: "tool_calls",
			message: {
				role: "assistant",
				content: null,
				tool_calls: [{ id, type: "function", function: { name, arguments: JSON.stringify(args) } }],
			},
		},
	],
})
beforeEach(() => {
	vi.clearAllMocks()
	vi.mocked(runAgentJob).mockResolvedValue("VOTE: approve\nREASONING: All details retained.")
})
afterEach(() => vi.restoreAllMocks())

it("keeps saving tools out of the worker and confines suggest_memory to its dedicated scope", async () => {
	const publish = vi.fn<MemoryPublisher>(() => Promise.resolve({ ids: ["garden"] }))
	const requests: OpenAI.Chat.ChatCompletionCreateParamsNonStreaming[] = []
	mock.create.mockImplementation((request: OpenAI.Chat.ChatCompletionCreateParamsNonStreaming) => {
		requests.push(structuredClone(request))
		if (requests.length === 1)
			return Promise.resolve(toolReply("memory_update", { id: "garden", text: "Unreviewed" }))
		if (requests.length === 2) {
			expect(publish).not.toHaveBeenCalled()
			expect(JSON.stringify(request.messages)).toContain("unavailable")
			return Promise.resolve(toolReply("suggest_memory", proposal("All original details.")))
		}
		return Promise.resolve(toolReply("memory_publish", {}))
	})
	const result = await memoryAgent(settings, "Worker instructions", { anchor: "garden" }, [{ id: "garden" }], publish)
	expect(memoryWasPublished(result)).toBe(true)
	expect(publish).toHaveBeenCalledOnce()
	for (const request of requests.slice(0, 2))
		expect(request.tools?.map((t) => (t.type === "function" ? t.function.name : ""))).toEqual(["suggest_memory"])
	expect(requests[2].tools?.map((t) => (t.type === "function" ? t.function.name : ""))).toEqual(["memory_publish"])
	expect(requests[0].messages).toHaveLength(2)
	expect(requests[0].max_tokens).toBe(32768)
	const ordinary = getBuiltinToolDefinitions({ agentRunner: () => Promise.resolve("") })
	expect(
		ordinary.some((t) => t.type === "function" && ["suggest_memory", "memory_publish"].includes(t.function.name)),
	).toBe(false)
})
it("returns MAGI rejection to the same worker, reviews its corrections and lets MAGI save once", async () => {
	const publish = vi.fn<MemoryPublisher>(() => Promise.resolve({ ids: ["garden"] }))
	vi.mocked(runAgentJob)
		.mockResolvedValueOnce("VOTE: reject\nREASONING: Garlic was lost.")
		.mockResolvedValueOnce("VOTE: reject\nREASONING: Source information would be erased.")
		.mockResolvedValueOnce("VOTE: approve\nREASONING: Boundaries are coherent.")
		.mockResolvedValueOnce("CONSENSUS: reject\nTALLY: 1/3\nDISSENT: Garlic was lost.")
	const requests: OpenAI.Chat.ChatCompletionCreateParamsNonStreaming[] = []
	mock.create.mockImplementation((request: OpenAI.Chat.ChatCompletionCreateParamsNonStreaming) => {
		requests.push(structuredClone(request))
		if (requests.length === 1)
			return Promise.resolve(toolReply("suggest_memory", proposal("My fig thrives."), "first"))
		if (requests.length === 2) {
			expect(publish).not.toHaveBeenCalled()
			expect(request.messages).toHaveLength(4)
			expect(request.messages[3].role).toBe("tool")
			expect(request.messages[3].content).toContain("Garlic was lost")
			return Promise.resolve(
				toolReply("suggest_memory", proposal("My fig thrives. I planted garlic."), "corrected"),
			)
		}
		return Promise.resolve(toolReply("memory_publish", {}))
	})
	await memoryAgent(
		settings,
		"Worker instructions",
		{ anchor: "garden", memories: [{ id: "garden", text: "My fig thrives. I planted garlic." }] },
		[{ id: "garden" }],
		publish,
	)
	expect(runAgentJob).toHaveBeenCalledTimes(7)
	expect(publish).toHaveBeenCalledOnce()
	expect(publish.mock.calls[0][0].memories[0].text).toBe("My fig thrives. I planted garlic.")
})
it("resumes an interrupted review without regenerating the worker submission or finished votes", async () => {
	mock.create
		.mockResolvedValueOnce(toolReply("suggest_memory", proposal("The full original story.")))
		.mockResolvedValue(toolReply("memory_publish", {}))
	vi.mocked(runAgentJob)
		.mockResolvedValueOnce("VOTE: approve\nREASONING: Complete.")
		.mockRejectedValueOnce(new Error("Transient model failure"))
	const state: MemoryAgentState = {},
		publish = vi.fn<MemoryPublisher>(() => Promise.resolve({ ids: ["garden"] }))
	await expect(
		memoryAgent(settings, "Worker", { anchor: "garden" }, [{ id: "garden" }], publish, undefined, state),
	).rejects.toThrow("Transient model failure")
	expect(publish).not.toHaveBeenCalled()
	await memoryAgent(settings, "Worker", { anchor: "garden" }, [{ id: "garden" }], publish, undefined, state)
	expect(mock.create).toHaveBeenCalledTimes(2)
	expect(vi.mocked(runAgentJob).mock.calls.map((call) => call[1]?.agent)).toEqual([
		"magi-melchior",
		"magi-balthasar",
		"magi-balthasar",
		"magi-caspar",
	])
})
it("resumes MAGI's pending publication tool without repeating any model call", async () => {
	mock.create
		.mockResolvedValueOnce(toolReply("suggest_memory", proposal("A complete memory.")))
		.mockResolvedValue(toolReply("memory_publish", {}))
	const publish = vi
		.fn()
		.mockRejectedValueOnce(new Error("Embedding unavailable"))
		.mockResolvedValue({ ids: ["garden"] })
	const state: MemoryAgentState = {}
	await expect(
		memoryAgent(settings, "Worker", { anchor: "garden" }, [{ id: "garden" }], publish, undefined, state),
	).rejects.toThrow("Embedding unavailable")
	await memoryAgent(settings, "Worker", { anchor: "garden" }, [{ id: "garden" }], publish, undefined, state)
	expect(mock.create).toHaveBeenCalledTimes(2)
	expect(runAgentJob).toHaveBeenCalledTimes(3)
	expect(publish).toHaveBeenCalledTimes(2)
})
it("retries only unreadable reviewer votes while retaining completed votes", async () => {
	mock.create
		.mockResolvedValueOnce(toolReply("suggest_memory", proposal("The full original story.")))
		.mockResolvedValue(toolReply("memory_publish", {}))
	vi.mocked(runAgentJob)
		.mockResolvedValueOnce("Incomplete answer")
		.mockResolvedValue("VOTE: approve\nREASONING: Complete.")
	const state: MemoryAgentState = {},
		publish = vi.fn<MemoryPublisher>(() => Promise.resolve({ ids: ["garden"] }))
	await expect(
		memoryAgent(settings, "Worker", { anchor: "garden" }, [{ id: "garden" }], publish, undefined, state),
	).rejects.toThrow("CONSENSUS: error")
	await memoryAgent(settings, "Worker", { anchor: "garden" }, [{ id: "garden" }], publish, undefined, state)
	expect(mock.create).toHaveBeenCalledTimes(2)
	expect(vi.mocked(runAgentJob).mock.calls.map((call) => call[1]?.agent)).toEqual([
		"magi-melchior",
		"magi-balthasar",
		"magi-caspar",
		"magi-melchior",
	])
	expect(publish).toHaveBeenCalledOnce()
})

it("keeps a proposed personal-history discard from publishing when MAGI rejects it", async () => {
	const publish = vi.fn<MemoryPublisher>(() => Promise.resolve({ ids: [] }))
	const source = {
		id: "history",
		text: "Aristeidis described losing his dog and how deeply he missed him.",
		taxonomies: { memory_type: [{ type: "text", text: "reflection" }] },
	}
	vi.mocked(runAgentJob)
		.mockResolvedValueOnce("VOTE: reject\nREASONING: This is Aristeidis's personal history despite its label.")
		.mockResolvedValueOnce("VOTE: reject\nREASONING: The proposed discard loses a meaningful personal account.")
		.mockResolvedValueOnce("VOTE: approve\nREASONING: Accept.")
		.mockResolvedValueOnce("CONSENSUS: reject\nTALLY: 1/3\nDISSENT: Preserve personal history.")
	let requests = 0
	mock.create.mockImplementation(() => {
		requests++
		if (requests === 1)
			return Promise.resolve(
				toolReply("suggest_memory", {
					memories: [],
					discard: [{ id: source.id, reason: "An old reflection." }],
					needs_context: [],
					rationale: "Forget it.",
				}),
			)
		if (requests === 2) {
			expect(publish).not.toHaveBeenCalled()
			return Promise.resolve(
				toolReply("suggest_memory", {
					memories: [],
					discard: [],
					needs_context: [],
					rationale: "Keep this personal account unchanged.",
				}),
			)
		}
		return Promise.resolve(toolReply("memory_publish", {}))
	})
	const result = await memoryAgent(
		settings,
		"Worker instructions",
		{ anchor: source.id, memories: [source] },
		[source],
		publish,
	)
	expect(result.discard).toEqual([])
	expect(publish).toHaveBeenCalledOnce()
	expect(publish.mock.calls[0][0].discard).toEqual([])
	expect(vi.mocked(runAgentJob).mock.calls[0][0]).toContain(source.text)
	expect(vi.mocked(runAgentJob).mock.calls[0][0]).toContain("not its labels alone")
})
