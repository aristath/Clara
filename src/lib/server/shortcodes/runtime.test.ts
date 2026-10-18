import { afterEach, describe, expect, it, vi } from "vitest"
import { createRunToolExposure } from "../chat/tool-exposure"
import { chatStore } from "../chat/file-store"
import { fixtureSession } from "../chat/file-test-support"
import { createPersistentChatRun, finishRun } from "../chat/run-state"
import { executeShortcode } from "./runtime"
import { validateRecipe } from "./recipes"
import { ShortcodeParser, type ShortcodeInvocation } from "./parser"
import { getToolJobExecutor, stopToolJobs } from "../tools/jobs/service"
import { currentUserId } from "../core/users"
import { ToolJobStore } from "../tools/jobs/store"
import { ToolJobExecutor } from "../tools/jobs/executor"
import { testJobStore } from "../tools/jobs/test-support"
import {
	normalizeDisplayContent,
	normalizeContent,
	contentText,
	parseChatStreamLine,
	appendChatMessagePart,
	textContent,
} from "@clara/shared"
import { readClaraStatus } from "../status/store"
import { loadShortcodeSnapshot } from "./snapshot"
import { ShortcodeStore } from "./store"
import { callBuiltinTool } from "../tools/registry"
import { toWireMessages } from "../chat/messages"
import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { PLAYBOOKS_DIR } from "../core/paths"

const lease = {
	handles: () => [],
	states: () => [],
	ensureConnected: () => Promise.resolve(null),
	release: () => Promise.resolve(),
}
const definition = {
	description: "Set a status",
	has_content: true,
	show_content: false,
	props: {},
	tool_call: "set_status",
	tool_call_args: { text: "$content" },
}
function invocation(text = "Shortcode integration status"): ShortcodeInvocation {
	let invocation: ShortcodeInvocation | undefined
	const parser = new ShortcodeParser(
		[{ recipe: validateRecipe("signal", definition), revision: "version" }],
		() => undefined,
		(c) => (invocation = c),
	)
	parser.push(`<signal>${text}</signal>`)
	parser.finish()
	return invocation!
}
let sessionNumber = 0
function context(denied = false) {
	const id = `shortcodes-${++sessionNumber}`
	fixtureSession(chatStore(), id)
	const run = createPersistentChatRun(id)
	const exposure = createRunToolExposure({
		mcpLease: lease,
		mcpServers: [],
		toolContext: { sessionId: id },
		permissionScope: {
			profile: "chat",
			settings: denied
				? { toolPermissions: { profiles: { chat: { default: "allow", tools: { set_status: "deny" } } } } }
				: {},
			sessionId: id,
		},
		signal: run.abort.signal,
	})
	return { run, requestIndex: 0, workspace: "/tmp", toolExposure: exposure }
}
afterEach(async () => {
	await stopToolJobs()
})
describe("shortcode execution through real tools and persisted chat", () => {
	it("persists original markup, accepts one durable job, delivers its receipt and never repeats it on replay", async () => {
		const input = context(),
			value = invocation()
		const messages = await executeShortcode(value, input)
		const store = getToolJobExecutor().store
		const job = store.list().find((j) => j.owner.runId === input.run.id)!
		await getToolJobExecutor().wait(job.id)
		expect(job.name).toBe("set_status")
		expect(
			messages.some((m) => m.role === "tool" && typeof m.content === "string" && m.content.includes("pending")),
		).toBe(true)
		expect(readClaraStatus().text).toBe(value.content)
		// Admission uses the same ordinary job identity after a retry.
		await executeShortcode(value, input)
		expect(store.list().filter((j) => j.owner.runId === input.run.id)).toHaveLength(1)
		finishRun(input.run, "done")
		const saved = chatStore()
			.messages(input.run.sessionId)
			.find((m) => m.id === input.run.assistantMessageId)!
		const call = saved.content.parts.find((p) => p.type === "tool_call")!
		expect(call.type === "tool_call" && call.shortcode?.raw).toBe(value.raw)
		expect(call.type === "tool_call" && call.shortcode?.revision).toBe("version")
		expect(contentText(saved.content)).not.toContain("<signal>")
		expect(normalizeDisplayContent(saved.content).parts.filter((p) => p.type === "tool_call")).toHaveLength(1)
		const before = store.list().length
		await toWireMessages(
			{ id: saved.id, role: "assistant", content: saved.content },
			{ sessionId: input.run.sessionId },
		)
		let client = textContent("")
		for (const event of input.run.streamEvents) {
			const decoded = parseChatStreamLine(JSON.stringify(event))
			if (decoded && ["text", "tool_call", "tool_result", "audio", "image", "video"].includes(decoded.type))
				client = appendChatMessagePart(client, decoded as Parameters<typeof appendChatMessagePart>[1])
		}
		expect(normalizeContent(client).parts.find((p) => p.type === "tool_call")).toMatchObject({
			shortcode: { raw: value.raw },
		})
		expect(store.list()).toHaveLength(before)
		const reopened = new ToolJobStore(store.root)
		expect(reopened.get(job.id)?.status).toBe("succeeded")
	})
	it("does not repeat immediate tools that do not use a background job", async () => {
		const input = context()
		const execute = vi.fn(() => Promise.resolve({ ok: true, text: "Immediate action completed" }))
		input.toolExposure.dispatch = undefined
		input.toolExposure.execute = execute
		const value = invocation()
		await executeShortcode(value, input)
		await executeShortcode(value, input)
		expect(execute).toHaveBeenCalledOnce()
		finishRun(input.run, "done")
	})
	it("does not bypass permissions or execute a missing body", async () => {
		const input = context(true)
		expect(loadShortcodeSnapshot(input.toolExposure.availableDefinitions!(), new ShortcodeStore()).recipes).toEqual(
			[],
		)
		const messages = await executeShortcode(invocation(), input)
		expect(messages.at(-1)?.content).toContain("denied")
		expect(
			getToolJobExecutor()
				.store.list()
				.filter((j) => j.owner.runId === input.run.id),
		).toEqual([])
		const empty = { ...invocation(), content: "", error: "Content is missing" }
		expect((await executeShortcode(empty, { ...input, requestIndex: 1 })).at(-1)?.content).toContain(
			"Content is missing",
		)
		finishRun(input.run, "done")
	})
	it("lets Clara manage recipes through ordinary tools without advanced filesystem access", async () => {
		const call = async (action: string, extra: Record<string, unknown> = {}) => {
			const result = await callBuiltinTool(
				"shortcode_recipes",
				{ action, name: "managed", ...extra },
				{ profile: "chat" },
			)
			if (!result || typeof result === "string") throw new Error("Missing management result")
			return result
		}
		expect((await call("validate", { recipe: definition })).text).toContain("Nothing saved")
		const saved = await call("save", { recipe: definition, expected_revision: "missing" })
		expect((await call("read")).data?.revision).toBe(saved.data?.revision)
		await call("disable", { expected_revision: saved.data?.revision })
		expect(new ShortcodeStore().readRecipe("managed").recipe.enabled).toBe(false)
		await call("enable")
		await call("delete")
		const revisions = (await call("history")).data?.revisions as string[]
		expect(revisions).toContain(saved.data?.revision)
		await call("restore", { revision: saved.data?.revision, expected_revision: "missing" })
		expect((await call("list")).data?.items).toHaveLength(1)
		await call("delete")
	})
	it("binds a recipe to an actual existing playbook through the ordinary run_playbook tool", async () => {
		const { loadDeviceSettings, saveDeviceSettings } = await import("../core/settings")
		saveDeviceSettings({
			...loadDeviceSettings(),
			defaultModel: "test-model",
			llmBaseUrl: "http://localhost:9",
			mcpServers: [],
		})
		const directory = join(PLAYBOOKS_DIR, "shortcode-integration")
		mkdirSync(directory, { recursive: true })
		writeFileSync(
			join(directory, "playbook.json"),
			JSON.stringify({ name: "Shortcode integration", enabled: false }),
		)
		writeFileSync(join(directory, "playbook.js"), 'await finish({ok:true,text:"CAPTURED:" + process.env.source});')
		const recipe = validateRecipe("flow", {
			description: "Test playbook",
			has_content: true,
			props: {},
			playbook: "shortcode-integration",
			tool_call_args: { source: "$content" },
		})
		const input = context()
		const store = new ShortcodeStore()
		store.save("flow", recipe)
		expect(
			loadShortcodeSnapshot(input.toolExposure.availableDefinitions!(), store).recipes.map((s) => s.recipe.name),
		).toContain("flow")
		const result = await executeShortcode({ ...invocation("Exact source"), recipe }, input)
		expect(result[0]).toMatchObject({
			tool_calls: [
				{
					function: {
						name: "run_playbook",
						arguments: JSON.stringify({
							playbook_id: "shortcode-integration",
							inputs: { source: "Exact source" },
						}),
					},
				},
			],
		})
		const job = getToolJobExecutor()
			.store.list()
			.find((j) => j.owner.runId === input.run.id)!
		expect(job.args).toMatchObject({ playbook_id: "shortcode-integration", inputs: { source: "Exact source" } })
		const finished = await getToolJobExecutor().wait(job.id, undefined, 10000)
		expect(finished.status, JSON.stringify(finished.result)).toBe("succeeded")
		expect(finished.result?.text).toContain("CAPTURED:Exact source")
		await (await import("../playbooks/queue-worker")).stopPlaybookQueue()
		finishRun(input.run, "done")
	})
	it("recovers interrupted non-resumable actions as unknown without repeating a side effect", async () => {
		const store = testJobStore()
		const row = store.create({
			name: "set_status",
			args: { text: "uncertain" },
			callId: "sc-stable",
			mode: "async",
			owner: { userId: currentUserId(), runId: "interrupted", workspace: "/tmp" },
			resources: [],
			dependencies: [],
		})
		store.claim(row.id)
		let executed = 0
		const reopened = new ToolJobStore(store.root)
		const executor = new ToolJobExecutor(reopened, {
			execute: () => {
				executed++
				return Promise.resolve({ ok: true, text: "unexpected" })
			},
		})
		await executor.recover()
		expect(reopened.get(row.id)?.status).toBe("unknown")
		expect(reopened.get(row.id)?.result?.text).toContain("unknown")
		expect(executed).toBe(0)
	})
})
