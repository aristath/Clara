import displayRecipe from "../../../../data/shortcodes/display.json"
import presenceRecipe from "../../../../data/shortcodes/presence.json"
import innerThoughtRecipe from "../../../../data/shortcodes/inner-thought.json"
import { innerObservations, returnThought, thoughtState } from "../inner-voice/store"
import { presenceStore, PresenceStore } from "../presence/store"
import { roomContext } from "../presence/context"
import { runWithUserContext } from "../core/users"
import { afterEach, describe, expect, it, vi } from "vitest"
import { createRunToolExposure } from "../chat/tool-exposure"
import { chatStore, FileChatStore } from "../chat/file-store"
import { fixtureSession, fixtureSessionChange } from "../chat/file-test-support"
import { createPersistentChatRun, finishRun } from "../chat/run-state"
import { executeShortcode } from "./runtime"
import { validateRecipe } from "./recipes"
import { ShortcodeParser, type ShortcodeInvocation } from "./parser"
import { getToolJobExecutor, stopToolJobs } from "../tools/jobs/service"
import { currentUserId } from "../core/users"
import { ToolJobStore } from "../tools/jobs/store"
import { ToolJobExecutor } from "../tools/jobs/executor"
import { testJobStore } from "../tools/jobs/test-support"
import { normalizeContent, contentText, parseChatStreamLine, appendChatMessagePart, textContent } from "@clara/shared"
import { loadShortcodeSnapshot } from "./snapshot"
import { ShortcodeStore } from "./store"
import { callBuiltinTool } from "../tools/registry"
import { toWireMessages } from "../chat/messages"
import { executeToolCalls } from "../chat/tool-execution"
import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { PLAYBOOKS_DIR } from "../core/paths"
import { appRoot } from "../core/app-root"

const lease = {
	handles: () => [],
	states: () => [],
	ensureConnected: () => Promise.resolve(null),
	release: () => Promise.resolve(),
}
const definition = {
	description: "Save a private state",
	has_content: true,
	show_content: false,
	props: {},
	tool_call: "presence_write",
	tool_call_args: { text: "$content" },
}
async function invocation(text = "Shortcode integration presence"): Promise<ShortcodeInvocation> {
	let invocation: ShortcodeInvocation | undefined
	const parser = new ShortcodeParser(
		[{ recipe: validateRecipe("signal", definition), revision: "version" }],
		() => undefined,
		(c) => (invocation = c),
	)
	await parser.push(`<signal>${text}</signal>`)
	await parser.finish()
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
				? { toolPermissions: { profiles: { chat: { default: "allow", tools: { presence_write: "deny" } } } } }
				: {},
			sessionId: id,
		},
		signal: run.abort.signal,
	})
	return { run, requestIndex: 0, workspace: "/tmp", toolExposure: exposure }
}
afterEach(async () => {
	await stopToolJobs()
	vi.restoreAllMocks()
})
describe("shortcode execution through real tools and persisted chat", () => {
	it("redirects every available recipe name, including new elements, without advertising or executing it", async () => {
		const input = context()
		const snapshot = loadShortcodeSnapshot(
			input.toolExposure.availableDefinitions!(),
			new ShortcodeStore(join(appRoot(), "data", "shortcodes")),
			input.toolExposure.permissionScope,
		)
		const recipes = [
			...snapshot.recipes,
			{ recipe: validateRecipe("brand-new-element", definition), revision: "custom" },
		]
		expect(recipes.map(({ recipe }) => recipe.name)).toEqual(
			expect.arrayContaining(["inner-thought", "image", "brand-new-element"]),
		)
		input.toolExposure.setInlineActions!(recipes)
		try {
			for (const { recipe } of recipes) {
				const result = await executeToolCalls({
					...input,
					toolCalls: [
						{
							index: 0,
							id: recipe.name,
							type: "function",
							function: { name: recipe.name, arguments: "malformed arguments" },
						},
					],
				})
				expect(result[0].content).toContain(`The <${recipe.name}> inline element is available`)
				expect(result[0].content).toContain("Nothing was executed")
				input.toolExposure.completeStep!([recipe.name])
			}
			const listed = await input.toolExposure.execute("tools_list", {})
			expect(JSON.stringify(listed)).not.toContain("inline-actions")
			for (const { recipe } of recipes) {
				expect(
					input.toolExposure
						.visibleTools()
						.some((tool) => tool.type === "function" && tool.function.name === recipe.name),
				).toBe(false)
			}
			expect(
				getToolJobExecutor()
					.store.list()
					.filter((job) => job.owner.runId === input.run.id),
			).toHaveLength(0)
		} finally {
			finishRun(input.run, "done")
		}
	})
	it("starts a source-bound inner thought from streamed markup and returns it after the source file is reopened", async () => {
		await runWithUserContext("user-1", async () => {
			const input = context()
			let value: ShortcodeInvocation | undefined
			const parser = new ShortcodeParser(
				[{ recipe: validateRecipe("inner-thought", innerThoughtRecipe), revision: "installed" }],
				() => undefined,
				(invocation) => (value = invocation),
			)
			await parser.push("<inner-thought>Why does this idea feel unfinished?</inner-thought>")
			await parser.finish()
			try {
				const receipt = await executeShortcode(value!, input)
				expect(JSON.stringify(receipt.messages)).toContain("Private thought started.")
				const source = chatStore().messages(input.run.sessionId, { includeStreaming: true })[0]
				const call = source.content.parts.find((part) => part.type === "tool_call")!
				expect(call.type === "tool_call" && typeof call.args).toBe("string")
				const privateChat = chatStore("clara")
					.sessions()
					.find((session) => {
						return thoughtState(session.id)?.source.sessionId === input.run.sessionId
					})!
				expect(thoughtState(privateChat.id)?.source.messageId).toBe(source.id)
				finishRun(input.run, "done")
				returnThought(privateChat.id, "A selected reflection.")
				const reopened = new FileChatStore(chatStore().directory, "user-1", false)
				expect(innerObservations(input.run.sessionId, reopened)[0]).toMatchObject({
					role: "system",
					name: "clara_inner_reflection",
					content: expect.stringContaining("A selected reflection.") as unknown,
				})
				await executeShortcode(value!, input)
				expect(thoughtState(privateChat.id)?.status).toBe("returned")
			} finally {
				if (input.run.status === "running") finishRun(input.run, "done")
			}
		})
	})
	it("corrects a native collision without a job while the matching element executes its real backend", async () => {
		const input = context()
		const recipe = validateRecipe("presence_write", definition)
		const snapshot = { recipe, revision: "collision" }
		input.toolExposure.setInlineActions!([snapshot])
		const native = await executeToolCalls({
			...input,
			toolCalls: [
				{
					index: 0,
					id: "native-status",
					type: "function",
					function: {
						name: "presence_write",
						arguments: '{"text":"do not execute","_execution":{"mode":"async"}}',
					},
				},
			],
		})
		expect(native[0].content).toContain("Nothing was executed")
		expect(
			getToolJobExecutor()
				.store.list()
				.filter((j) => j.owner.runId === input.run.id),
		).toHaveLength(0)
		input.toolExposure.completeStep!(["presence_write"])
		const visible = input.toolExposure
			.visibleTools()
			.filter((t) => t.type === "function" && t.function.name === "presence_write")
		expect(visible).toHaveLength(0)
		let call: ShortcodeInvocation | undefined
		const parser = new ShortcodeParser(
			[snapshot],
			() => undefined,
			(c) => {
				call = c
			},
		)
		await parser.push("<presence_write>Real inline presence</presence_write>")
		await parser.finish()
		const created = vi.spyOn(getToolJobExecutor().store, "create")
		await executeShortcode(call!, input)
		expect(created).toHaveBeenCalledTimes(1)
		expect(created.mock.calls[0][0]).toMatchObject({
			name: "presence_write",
			args: { text: "Real inline presence" },
		})
		expect(input.run.streamEvents.findLast((event) => event.type === "tool_result")).toMatchObject({
			shortcode: { status: "completed" },
		})
		expect(presenceStore().list(1).entries[0]?.text).toBe("Real inline presence")
		finishRun(input.run, "done")
	})
	it("gives new retry actions a distinct identity even at the same source offset", async () => {
		const input = context()
		const created = vi.spyOn(getToolJobExecutor().store, "create")
		try {
			await executeShortcode(await invocation("First accepted presence"), input)
			await executeShortcode(await invocation("Different presence after retry"), {
				...input,
				generationAttempt: 1,
			})
			// Delivered jobs may already be pruned while the asynchronous parser
			// accepts the next action. Inspect admissions and retained receipts.
			expect(created).toHaveBeenCalledTimes(2)
			const calls = input.run.streamEvents.filter((event) => event.type === "tool_call")
			expect(calls).toHaveLength(2)
			expect(calls[0].id).not.toBe(calls[1].id)
			expect(
				input.run.streamEvents
					.filter((event) => event.type === "tool_result")
					.map((event) => event.shortcode?.status),
			).toEqual(["completed", "completed"])
			expect(presenceStore().list(1).entries[0]?.text).toBe("Different presence after retry")
		} finally {
			created.mockRestore()
			finishRun(input.run, "done")
		}
	})
	it("persists original markup, accepts one durable job, delivers its receipt and never repeats it on replay", async () => {
		const input = context(),
			value = await invocation()
		expect(
			input.toolExposure.availableDefinitions!().some(
				(t) => t.type === "function" && t.function.name === "presence_write",
			),
		).toBe(true)
		const visible = input.toolExposure.visibleTools()
		expect(visible.some((t) => t.type === "function" && t.function.name === "presence_write")).toBe(false)
		const store = getToolJobExecutor().store
		const created = vi.spyOn(store, "create"),
			finished = vi.spyOn(store, "finish")
		const messages = await executeShortcode(value, input)
		expect(created).toHaveBeenCalledTimes(1)
		expect(created.mock.calls[0][0]).toMatchObject({ name: "presence_write", args: { text: value.content } })
		expect(finished.mock.results.find((result) => result.type === "return")?.value).toMatchObject({
			name: "presence_write",
			status: "succeeded",
		})
		expect(
			messages.messages.some(
				(m) => m.role === "system" && typeof m.content === "string" && m.content.includes("completed"),
			),
		).toBe(true)
		expect(presenceStore().list(1).entries[0]?.text).toBe(value.content)
		expect(input.toolExposure.visibleTools()).toEqual(visible)
		// Generic execute is also used by harnesses without durable dispatch.
		await input.toolExposure.execute("presence_write", { text: "Immediate harness presence" })
		expect(input.toolExposure.visibleTools()).toEqual(visible)
		// A model-authored native call, unlike a harness call, retains its schema.
		input.toolExposure.completeStep!(["presence_write"])
		expect(
			input.toolExposure
				.visibleTools()
				.some((t) => t.type === "function" && t.function.name === "presence_write"),
		).toBe(true)
		// Admission uses the same ordinary job identity after a retry.
		await executeShortcode(value, input)
		expect(created).toHaveBeenCalledTimes(1)
		finishRun(input.run, "done")
		const saved = chatStore()
			.messages(input.run.sessionId)
			.find((m) => m.id === input.run.assistantMessageId)!
		const call = saved.content.parts.find((p) => p.type === "tool_call")!
		expect(call.type === "tool_call" && call.shortcode?.raw).toBe(value.raw)
		expect(call.type === "tool_call" && call.shortcode?.revision).toBe("version")
		expect(contentText(saved.content)).not.toContain("<signal>")
		expect(normalizeContent(saved.content).parts.filter((p) => p.type === "tool_call")).toHaveLength(1)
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
		const source = chatStore()
		const reopened = new FileChatStore(source.directory, source.userId, false)
		expect(reopened.messages(input.run.sessionId).find((message) => message.id === saved.id)?.content).toEqual(
			saved.content,
		)
	})
	it("does not repeat immediate tools that do not use a background job", async () => {
		const input = context()
		const execute = vi.fn(() => Promise.resolve({ ok: true, text: "Immediate action completed" }))
		input.toolExposure.dispatch = undefined
		input.toolExposure.execute = execute
		const value = await invocation()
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
		const messages = await executeShortcode(await invocation(), input)
		expect(messages.messages.at(-1)?.content).toContain("denied")
		expect(
			getToolJobExecutor()
				.store.list()
				.filter((j) => j.owner.runId === input.run.id),
		).toEqual([])
		const empty = { ...(await invocation()), content: "", error: "Content is missing" }
		expect((await executeShortcode(empty, { ...input, requestIndex: 1 })).messages.at(-1)?.content).toContain(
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
		await store.save("flow", recipe)
		expect(
			loadShortcodeSnapshot(input.toolExposure.availableDefinitions!(), store).recipes.map((s) => s.recipe.name),
		).toContain("flow")
		const admitted = vi.spyOn(getToolJobExecutor().store, "create")
		const completed = vi.spyOn(getToolJobExecutor().store, "finish")
		const result = await executeShortcode({ ...(await invocation("Exact source")), recipe }, input)
		expect(result.messages.find((m) => m.role === "system" && m.name === "shortcode_receipt")).toMatchObject({
			role: "system",
			name: "shortcode_receipt",
		})
		expect(result.messages.some((message) => "tool_calls" in message)).toBe(false)

		expect(admitted).toHaveBeenCalledTimes(1)
		expect(admitted.mock.calls[0][0].args).toMatchObject({
			playbook_id: "shortcode-integration",
			inputs: { source: "Exact source" },
		})
		const outcome = () => {
			for (const result of completed.mock.results)
				if (result.type === "return" && result.value.name === "run_playbook") return result.value
			return undefined
		}
		await expect.poll(outcome, { timeout: 10000 }).toMatchObject({
			status: "succeeded",
			result: { text: expect.stringContaining("CAPTURED:Exact source") as unknown },
		})

		await (await import("../playbooks/queue-worker")).stopPlaybookQueue()
		finishRun(input.run, "done")
	})
	it("recovers interrupted non-resumable actions as unknown without repeating a side effect", async () => {
		const store = testJobStore()
		const row = store.create({
			name: "presence_write",
			args: { text: "uncertain" },
			callId: "sc-stable",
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

describe("presence recipe through the shared runtime", () => {
	it.each(["conversation", "generic autonomy", "user autonomy"])(
		"writes private presence in %s and can read it from another conversation",
		async (kind) => {
			await runWithUserContext(kind === "generic autonomy" ? "clara" : "user-1", async () => {
				const input = context()
				if (kind !== "conversation")
					fixtureSessionChange(chatStore(), input.run.sessionId, {
						meta: {
							system: {
								kind: "autonomy",
								autonomyKind: kind === "generic autonomy" ? "generic" : "user",
								ownerUserId: "user-1",
							},
						},
					})
				const before = presenceStore().list(100).entries.length
				const recipe = validateRecipe("presence", presenceRecipe)
				const values: ShortcodeInvocation[] = [],
					visible: string[] = []
				const parser = new ShortcodeParser(
					[{ recipe, revision: "installed" }],
					(text) => visible.push(text),
					(value) => values.push(value),
				)
				await parser.push(
					"A reply. <presence>Verification entry: presence integration " + kind + ".</presence> Done.",
				)
				await parser.finish()
				expect(values).toHaveLength(1)
				const receipts = await executeShortcode(values[0], input)
				expect(
					receipts.messages.some(
						(r) =>
							r.role === "system" &&
							(typeof r.content === "string" ? r.content : "").includes("Presence saved"),
					),
				).toBe(true)
				expect(visible.join("")).not.toContain("Verification entry")
				expect(await roomContext()).toContain("Verification entry: presence integration " + kind)
				await executeShortcode(values[0], input)
				expect(presenceStore().list(100).entries).toHaveLength(before + 1)
				const original = presenceStore().list(1).entries[0]
				const read = await runWithUserContext("user-1", () =>
					callBuiltinTool("presence_read", { id: original.id }),
				)
				expect(typeof read === "object" && read?.data?.entry).toEqual(original)
				// A recovered detached execution receives the same stable invocation identity.
				const replay = await callBuiltinTool(
					"presence_write",
					{ text: values[0].content },
					{
						invocationId: `${input.run.id}:${input.run.streamEvents.find((e) => e.type === "tool_call")!.id}`,
					},
				)
				expect(typeof replay === "object" && replay?.data?.entry).toEqual(original)
				finishRun(input.run, "done")
			})
		},
	)
	it("does not execute quoted, code or historical examples and reports a failed write", async () => {
		const recipe = validateRecipe("presence", presenceRecipe),
			invocations: ShortcodeInvocation[] = []
		const parser = new ShortcodeParser(
			[{ recipe, revision: "installed" }],
			() => undefined,
			(v) => invocations.push(v),
		)
		await parser.push(
			'`<presence>code</presence>`\n> <presence>blockquote</presence>\n"<presence>quoted</presence>"\n',
		)
		await parser.finish()
		expect(invocations).toHaveLength(0)
		const input = context(),
			values: ShortcodeInvocation[] = []
		const active = new ShortcodeParser(
			[{ recipe, revision: "installed" }],
			() => undefined,
			(v) => values.push(v),
		)
		await active.push("<presence>Verification entry: failing write.</presence>")
		await active.finish()
		vi.spyOn(PresenceStore.prototype, "writeAsync").mockRejectedValueOnce(new Error("Storage unavailable"))
		const receipts = await executeShortcode(values[0], input)
		expect(
			receipts.messages.some(
				(r) =>
					r.role === "system" &&
					(typeof r.content === "string" ? r.content : "").includes("Storage unavailable"),
			),
		).toBe(true)
		expect(input.run.streamEvents.some((e) => e.type === "tool_result" && e.isError)).toBe(true)
		vi.restoreAllMocks()
		finishRun(input.run, "done")
	})
})

it("continues only recipes that explicitly depend on their completed result", async () => {
	const input = context()
	const value = await invocation()
	value.recipe = validateRecipe("signal", {
		...definition,
		continue_on_result: true,
		tool_call_args: { text: "$content", _execution: { mode: "wait" } },
	})
	const execution = await executeShortcode(value, input)
	expect(execution.continue).toBe(true)
	expect(execution.messages.find((m) => m.role === "system" && m.name === "shortcode_receipt")).toMatchObject({
		role: "system",
		name: "shortcode_receipt",
	})
	expect(JSON.stringify(execution.messages)).toContain("inline_action_result")
	expect(execution.messages.some((m) => "tool_calls" in m)).toBe(false)
	finishRun(input.run, "done")
})

it("returns successful receipts for identical presence text from different attempts", async () => {
	await runWithUserContext("presence-repeated-attempts", async () => {
		const first = await callBuiltinTool(
			"presence_write",
			{ text: "I feel settled and ready to listen." },
			{ invocationId: "first-attempt" },
		)
		const repeated = await callBuiltinTool(
			"presence_write",
			{ text: "  I feel settled and\nready to listen.  " },
			{ invocationId: "another-attempt" },
		)
		if (!first || typeof first === "string" || !repeated || typeof repeated === "string")
			throw new Error("Expected structured presence receipts")
		expect(first.ok).toBe(true)
		expect(repeated.ok).toBe(true)
		expect(repeated.data).toEqual(first.data)
		expect(presenceStore().list().entries).toHaveLength(1)
		expect((await roomContext()).match(/I feel settled and ready to listen\./g)).toHaveLength(1)
	})
})

it("identifies unchanged results across new call IDs and timestamps, while changed actions remain new", async () => {
	const input = context()
	const action = await invocation("A steady mood")
	action.recipe = validateRecipe("signal", {
		...definition,
		continue_on_result: true,
		tool_call_args: { text: "$content", _execution: { mode: "wait" } },
	})
	try {
		const first = await executeShortcode(action, input)
		const second = await executeShortcode(action, { ...input, requestIndex: 1 })
		expect(first.continue).toBe(true)
		expect(second.continue).toBe(true)
		expect(second.messages).not.toEqual(first.messages)
		expect(second.continuationKey).toBe(first.continuationKey)
		const changed = { ...action, content: "A different mood", raw: "<signal>A different mood</signal>" }
		expect((await executeShortcode(changed, { ...input, requestIndex: 2 })).continuationKey).not.toBe(
			first.continuationKey,
		)
	} finally {
		finishRun(input.run, "done")
	}
})

it("recovers the incident's native call as a real inline action with its selected asset intact", async () => {
	const input = context()
	const snapshot = { recipe: validateRecipe("display", displayRecipe), revision: "display-test" }
	input.toolExposure.setInlineActions!([snapshot])
	const dispatch = vi.spyOn(input.toolExposure, "dispatch").mockResolvedValue({
		ok: true,
		text: "Phone display updated.",
		data: { mode: "media", asset_id: "saved-image" },
	})
	const wrong = 'display mode="media" asset_id="saved-image"/'
	const correction = await executeToolCalls({
		...input,
		toolCalls: [{ index: 0, id: "mistaken-display", type: "function", function: { name: wrong, arguments: "{}" } }],
	})
	expect(dispatch).not.toHaveBeenCalled()
	expect(correction[0].content).toContain('Write: <display mode="media" asset_id="saved-image"/>')
	const example = input.toolExposure.inlineActionCorrection!(wrong)!.text.split("\nWrite: ")[1]
	const calls: ShortcodeInvocation[] = []
	const parser = new ShortcodeParser(
		[snapshot],
		() => undefined,
		(call) => calls.push(call),
	)
	for (const char of example) await parser.push(char)
	await parser.finish()
	expect(calls[0].error).toBeUndefined()
	const outcome = await executeShortcode(calls[0], input)
	expect(dispatch).toHaveBeenCalledTimes(1)
	expect(dispatch.mock.calls[0].slice(0, 2)).toEqual([
		"display_set",
		{ text: "", mode: "media", expression: "calm", asset_id: "saved-image" },
	])
	expect(
		outcome.messages.some(
			(message) =>
				typeof message.content === "string" &&
				message.content.includes('"status":"completed"') &&
				message.content.includes('"name":"display"'),
		),
	).toBe(true)
	finishRun(input.run, "done")
})
