import { beforeEach, describe, expect, it, vi } from "vitest"
import type { Settings } from "$lib/types/settings"
import type { StreamWithToolsOptions } from "../llm/tool-loop"

const modelMocks = vi.hoisted(() => ({
	createLLMClient: vi.fn(() => ({})),
	release: vi.fn(() => Promise.resolve()),
	acquireMcpPool: vi.fn(),
	listSkills: vi.fn(() => Promise.resolve([])),
	streamWithTools: vi.fn(),
}))

vi.mock("../integrations/llm", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../integrations/llm")>()
	return { ...actual, createLLMClient: modelMocks.createLLMClient }
})

vi.mock("../integrations/mcp-pool", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../integrations/mcp-pool")>()
	return { ...actual, acquireMcpPool: modelMocks.acquireMcpPool }
})

vi.mock("../instructions/skills", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../instructions/skills")>()
	return { ...actual, listSkills: modelMocks.listSkills }
})

vi.mock("../llm/tool-loop", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../llm/tool-loop")>()
	return { ...actual, streamWithTools: modelMocks.streamWithTools }
})

const { createSessionsDb } = await import("../core/user-db")
const { createEventDb } = await import("../events/store")
const { llmString } = await import("../llm/strings")
const { runAutonomyTick } = await import("./service")

const settings: Settings = {
	llmBaseUrl: "http://localhost:8080/v1",
	llmApiKey: "local",
	defaultModel: "model",
	mcpServers: [],
	contextSize: 0,
	workspace: "/tmp",
}

type CapturedStreamCall = [unknown, string, string, unknown, StreamWithToolsOptions?]

async function* completedTurn() {
	await Promise.resolve()
	yield { kind: "done" as const, result: "no action" }
}

function capturedStreamCall(): CapturedStreamCall {
	const call = modelMocks.streamWithTools.mock.calls.at(-1) as unknown as CapturedStreamCall | undefined
	if (!call) throw new Error("Expected streamWithTools to be called")
	return call
}

describe("autonomy model prompts", () => {
	beforeEach(() => {
		vi.clearAllMocks()
		modelMocks.acquireMcpPool.mockResolvedValue({ release: modelMocks.release })
		modelMocks.streamWithTools.mockImplementation(() => completedTurn())
	})

	it("uses HEARTBEAT.md instead of a generic behavioral system prompt", async () => {
		const sessionsHandle = createSessionsDb(":memory:")
		try {
			await runAutonomyTick({
				settings,
				sessionsHandle,
				identity: { soul: "", user: "" },
				heartbeatInstructions: "Default generic guidance.",
				now: 1500,
				isAgentBusy: () => false,
				logger: null,
			})

			const [, , prompt, , options] = capturedStreamCall()
			expect(prompt).toContain("Default generic guidance.")
			expect(options).not.toHaveProperty("systemPrompt")
		} finally {
			sessionsHandle.db.close()
		}
	})

	it("keeps the user-autonomy constraint in the system prompt", async () => {
		const sessionsHandle = createSessionsDb(":memory:")
		const eventHandle = createEventDb(":memory:")
		const now = new Date(2030, 0, 14, 12, 0, 0).getTime()
		eventHandle.createItem({ title: "Project planning meeting", at: { year: 2030, month: 1, day: 14, hour: 15 } })
		try {
			await runAutonomyTick({
				kind: "user",
				settings,
				sessionsHandle,
				eventHandle,
				identity: { soul: "", user: "" },
				now,
				isAgentBusy: () => false,
				logger: null,
			})

			const [, , , , options] = capturedStreamCall()
			expect(options).toMatchObject({ systemPrompt: llmString("autonomy.user.system_prompt") })
		} finally {
			sessionsHandle.db.close()
		}
	})
})
