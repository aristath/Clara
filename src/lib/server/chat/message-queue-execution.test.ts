import { afterEach, expect, it, vi } from "vitest"
import { textContent } from "@clara/shared"
import { currentUserId } from "../core/users"
import { loadDeviceSettings } from "../core/settings"
import { getToolJobStore } from "../tools/jobs/runtime-store"
import { chatStore } from "./file-store"
import { fixtureMessage, fixtureSession, fixtureRunRecord } from "./file-test-support"
import { updateQueueRecord } from "./queue-store"
import { recoverFileChats } from "./recovery"
import * as queue from "./message-queue"
import { stopToolJobs } from "../tools/jobs/service"
import type { ChatRun } from "./run-state"
let finishRun: (() => void) | undefined

const physical = vi.hoisted(() => ({
	start: vi.fn(),
	mcp: vi.fn<(...args: unknown[]) => Promise<unknown>>(),
	poll: vi.fn<(...args: unknown[]) => Promise<unknown>>(),
}))
vi.mock("../integrations/mcp-pool", () => {
	const lease = () => ({
		handles: () => [
			{
				name: "sentinel",
				generation: "accepted-generation",
				tools: [
					{ name: "task_runs_enqueue", inputSchema: { type: "object", properties: {} } },
					{
						name: "task_run_get",
						inputSchema: { type: "object", properties: { run_id: { type: "string" } } },
					},
				],
			},
		],
		release: () => Promise.resolve(),
	})
	return {
		acquireMcpPool: () => Promise.resolve(lease()),
		retainMcpGeneration: (generation: string) => {
			expect(generation).toBe("accepted-generation")
			const selected = lease()
			return {
				...selected,
				states: () => [{ name: "sentinel", status: "available" }],
				ensureConnected: () => Promise.resolve(selected.handles()[0]),
			}
		},
	}
})

vi.mock("../integrations/mcp-engine", () => ({
	mcpQueryAsync: (operation: unknown, fields: { name: string }, signal: AbortSignal) =>
		(fields.name === "task_runs_enqueue" ? physical.mcp : physical.poll)(operation, fields, signal),
}))
vi.mock("./runner", () => ({
	getSteerableChatRun: () => null,
	enqueueSteer: () => false,
	getChatRun: () => null,
	hasRunningChatRun: () => false,
	startPersistentChatRun: physical.start,
}))
vi.mock("./sessions", () => ({ chatSessionIsLocked: () => false }))
afterEach(async () => {
	queue.stopChatMessageQueue()
	finishRun?.()
	await stopToolJobs()
})

it("observes a pending external action across a disk restart without submitting it again", async () => {
	physical.start.mockImplementation((input: { sessionId: string }, runId: string) => {
		const run = { id: runId, sessionId: input.sessionId, status: "running" } as ChatRun
		const completion = new Promise<void>((resolve) => {
			finishRun = () => {
				run.status = "done"
				resolve()
			}
		})
		return { run, completion }
	})
	recoverFileChats(chatStore())
	if (!chatStore().session("a")) fixtureSession(chatStore(), "a", "a", 1, 1, null)
	const item = queue.queueChatMessage({ requestId: "send-once", sessionId: "a", content: textContent("send once") })
	const messageId = Number(fixtureMessage(chatStore(), "a", "user", JSON.stringify(textContent("send once")), 1))
	fixtureRunRecord(chatStore(), "origin", "Origin", "a", "running", 1, 1)
	updateQueueRecord(item.id, { status: "running", message_id: messageId, run_id: "origin" })
	const { restartTestCoreOwner } = await import("../../../server/test-core-owner")
	const service = await import("../tools/jobs/service")
	const { settingsMutation } = await import("../core/settings-engine")
	await settingsMutation("write-device", {
		value: {
			...loadDeviceSettings(),
			mcpServers: [{ name: "sentinel", command: "controlled" }],
			toolPermissions: { profiles: { chat: { default: "allow", tools: {} } } },
		},
	})
	chatStore().update("a", (chat) => {
		chat.metadata.meta.advanced_tools_enabled = true
	})
	physical.mcp.mockResolvedValue({
		text: JSON.stringify({ items: [{ id: "remote-process" }] }),
		images: [],
		isError: false,
	})
	physical.poll.mockResolvedValue({ text: '{"id":"remote-process","status":"running"}', images: [], isError: false })
	const firstStore = getToolJobStore()
	const job = await service.enqueueToolJob({
		name: "mcp__sentinel__task_runs_enqueue",
		args: {},
		callId: "send",
		owner: {
			userId: currentUserId(),
			sessionId: "a",
			runId: "origin",
			workspace: "/tmp",
			continuation: { agentId: "mail-agent", skillId: "mail-skill", temperature: 0.4 },
		},
		resources: [],
		dependencies: [],
	})
	await vi.waitFor(() => expect(firstStore.get(job.id)?.status).toBe("pending"), { timeout: 5000 })
	await service.stopToolJobs()
	await restartTestCoreOwner()
	recoverFileChats(chatStore())
	physical.poll.mockResolvedValue({ text: '{"id":"remote-process","status":"done"}', images: [], isError: false })
	try {
		await queue.processChatMessageQueue()
		expect(physical.start).not.toHaveBeenCalled()
		await service.waitForToolJob(job.id)
		await queue.processChatMessageQueue()
		expect(physical.mcp).toHaveBeenCalledExactlyOnceWith(
			"call",
			expect.objectContaining({
				generation: "accepted-generation",
				name: "task_runs_enqueue",
				callKey: "origin:send",
			}),
			expect.any(AbortSignal),
		)
		expect(physical.start).toHaveBeenCalledWith(
			expect.objectContaining({
				messages: [],
				resumeJobIds: [job.id],
				agentId: "mail-agent",
				skillId: "mail-skill",
				temperature: 0.4,
			}),
			expect.any(String),
		)
	} finally {
		await service.stopToolJobs()
	}
})
