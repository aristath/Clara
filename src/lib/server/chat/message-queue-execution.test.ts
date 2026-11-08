import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { CLARA_DIR } from "../core/paths"
import { domainQueryAsync } from "../core/domain-client"
import { completeNativeModel, nativeChatModel } from "./native-model-test-support"
import { abortChatRun, getChatRun, runningChatSessionIds } from "./run-state"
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
let model: Awaited<ReturnType<typeof nativeChatModel>>

const physical = vi.hoisted(() => ({
	mcp: vi.fn<(...args: unknown[]) => Promise<unknown>>(),
	poll: vi.fn<(...args: unknown[]) => Promise<unknown>>(),
}))
vi.mock("../integrations/mcp-pool", () => {
	const lease = () => ({
		handles: () => [sentinelHandle()],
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

function sentinelHandle() {
	return {
		name: "sentinel",
		generation: "accepted-generation",
		tools: [
			{ name: "task_runs_enqueue", inputSchema: { type: "object", properties: {} } },
			{ name: "task_run_get", inputSchema: { type: "object", properties: { run_id: { type: "string" } } } },
		],
	}
}
vi.mock("../integrations/mcp-engine", () => ({
	mcpQuery: () => ({ handles: [sentinelHandle()], states: [{ name: "sentinel", status: "available" }] }),
	mcpQueryAsync: (operation: unknown, fields: { name: string }, signal: AbortSignal) => {
		if (operation === "release") return Promise.resolve({ handles: [], states: [] })
		if (operation === "ensure") return Promise.resolve(sentinelHandle())
		return (fields.name === "task_runs_enqueue" ? physical.mcp : physical.poll)(operation, fields, signal)
	},
}))
afterEach(async () => {
	await queue.stopChatMessageQueue()
	for (const session of runningChatSessionIds()) {
		const run = getChatRun(null, session)!
		await abortChatRun(run)
		await domainQueryAsync({ domain: "chat-execution", command: "wait", user: run.userId, id: run.id })
	}
	await stopToolJobs()
	await model?.close()
})

it("observes a pending external action across a disk restart without submitting it again", async () => {
	model = await nativeChatModel()
	mkdirSync(join(CLARA_DIR, "agents"), { recursive: true })
	mkdirSync(join(CLARA_DIR, "skills/mail-skill"), { recursive: true })
	writeFileSync(join(CLARA_DIR, "CONTEXT.md"), "{{AGENT_INSTRUCTIONS}} {{SKILL}}{{CHAT_MESSAGES}}")
	writeFileSync(join(CLARA_DIR, "agents/mail-agent.md"), "---\nname: Mail agent\n---\nSELECTED_MAIL_AGENT")
	writeFileSync(join(CLARA_DIR, "skills/mail-skill/SKILL.md"), "---\nname: Mail skill\n---\nSELECTED_MAIL_SKILL")

	recoverFileChats(chatStore())
	if (!chatStore().session("a")) fixtureSession(chatStore(), "a", "a", 1, 1, null)
	const item = await queue.queueChatMessage({
		requestId: "send-once",
		sessionId: "a",
		content: textContent("send once"),
	})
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
		expect(model.inputs).toHaveLength(0)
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
		await vi.waitFor(() => expect(model.inputs).toHaveLength(1), { timeout: 5000 })
		expect(model.inputs[0].temperature).toBe(0.4)
		const wire = JSON.stringify(model.inputs[0].messages)
		expect(wire).toContain("SELECTED_MAIL_AGENT")
		expect(wire).toContain("SELECTED_MAIL_SKILL")
		expect(JSON.stringify(getToolJobStore().getResult(job.id))).toContain("remote-process")
		const run = getChatRun(null, "a")!
		completeNativeModel(model.requests[0], "Collected the original action.")
		await domainQueryAsync({ domain: "chat-execution", command: "wait", user: run.userId, id: run.id })
		await queue.processChatMessageQueue()
		expect(model.inputs).toHaveLength(1)
		expect(physical.mcp).toHaveBeenCalledOnce()
		expect(
			chatStore()
				.messages("a")
				.filter((message) => message.role === "user"),
		).toHaveLength(1)
	} finally {
		await service.stopToolJobs()
	}
})
