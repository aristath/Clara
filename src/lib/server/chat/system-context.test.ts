import { afterEach, expect, it, vi } from "vitest"
import { mkdirSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { CLARA_DIR } from "../core/paths"
import { saveIdentity } from "../core/identity"
import { runWithUserContext } from "../core/users"
import { chatStore } from "./file-store"
import { fixtureSession } from "./file-test-support"
import { createRunToolExposure } from "./tool-exposure"
import { prepareSystemContext, projectSystemContext } from "./system-context"
import type { Settings } from "@clara/shared"
import { ShortcodeStore } from "../shortcodes/store"

vi.mock("../presence/weather", () => ({ currentRoomWeather: () => Promise.resolve(undefined) }))
const override = join(CLARA_DIR, "CONTEXT.md")
const settings: Settings = {
	llmBaseUrl: "http://unused.invalid",
	llmApiKey: "test",
	defaultModel: "unused",
	workspace: "/tmp",
	contextSize: 32768,
	mcpServers: [],
}
afterEach(() => rmSync(override, { force: true }))

it("refreshes hidden corrections with enabled, permitted recipes on each generation", async () => {
	const store = new ShortcodeStore()
	const definition = {
		description: "Save a private state",
		has_content: true,
		tool_call: "presence_write",
		tool_call_args: { text: "$content" },
		props: { mood: { type: "string", default: "calm" } },
	}
	const exposure = createRunToolExposure({
		mcpLease: {
			handles: () => [],
			states: () => [],
			ensureConnected: () => Promise.resolve(null),
			release: () => Promise.resolve(),
		},
		mcpServers: [],
	})
	const input = { settings, workspace: "/tmp", exposure }
	try {
		await store.save("notice", definition)
		const first = await prepareSystemContext(input)
		expect(exposure.visibleTools().map((t) => t.type === "function" && t.function.name)).toEqual(["tools_list"])
		expect(exposure.inlineActionCorrection!("notice")!.text).toContain(
			"All properties are optional and have defaults",
		)
		const search = await exposure.execute("tools_list", { group: "inline-actions" })
		const discovered =
			typeof search === "string" ? (JSON.parse(search) as { tools: { name: string }[] }) : undefined
		expect(discovered?.tools).toEqual([])
		expect(JSON.stringify(exposure.visibleTools())).not.toContain("inline-actions")
		await store.save("notice", { ...definition, props: { mood: { type: "string", default: "happy" } } })
		await prepareSystemContext(input)
		expect(exposure.inlineActionCorrection!("notice")!.text).toContain(
			"All properties are optional and have defaults",
		)
		expect(first.shortcodes[0].recipe.props.mood.default).toBe("calm")
		await store.save("notice", { ...definition, enabled: false })
		await prepareSystemContext(input)
		expect(exposure.inlineActionCorrection!("notice")).toBeUndefined()
		expect(exposure.inlineActionCorrection!('notice mood="happy"/')).toBeUndefined()
		expect(exposure.visibleTools()).toHaveLength(1)
		await store.save("notice", definition)
		await prepareSystemContext(input)
		await prepareSystemContext({ ...input, kind: "tool" })
		expect(exposure.visibleTools()).toHaveLength(1)
		await prepareSystemContext({ ...input, toolsEnabled: false })
		expect(exposure.visibleTools()).toHaveLength(1)
		const denied = createRunToolExposure({
			mcpLease: {
				handles: () => [],
				states: () => [],
				ensureConnected: () => Promise.resolve(null),
				release: () => Promise.resolve(),
			},
			mcpServers: [],
			permissionScope: {
				profile: "chat",
				settings: {
					toolPermissions: { profiles: { chat: { default: "allow", tools: { presence_write: "deny" } } } },
				},
			},
		})
		await prepareSystemContext({ ...input, exposure: denied })
		expect(denied.visibleTools()).toHaveLength(1)
		expect(denied.inlineActionCorrection!('notice mood="happy"/')).toBeUndefined()
		await store.save("notice", { ...definition, tool_call: "not_a_real_backend" })
		const invalid = await prepareSystemContext(input)
		expect(invalid.shortcodes).toHaveLength(0)
		expect(exposure.visibleTools()).toHaveLength(1)
	} finally {
		rmSync(join(store.directory, "notice.json"), { force: true })
	}
})

it("retains prior selection omissions when rendering the next request's additional omissions", async () => {
	mkdirSync(CLARA_DIR, { recursive: true })
	writeFileSync(override, "Omitted {{OMITTED_MESSAGES}} entries.\n{{CHAT_MESSAGES}}")
	const frame = await prepareSystemContext({ settings, workspace: "/tmp", omittedMessages: 2 })
	expect(frame.render()).toBe("Omitted 2 entries.")
	expect(frame.render(3)).toBe("Omitted 5 entries.")
})

it("keeps accumulated omission counts in runtime state without changing the leading context", async () => {
	mkdirSync(CLARA_DIR, { recursive: true })
	writeFileSync(
		override,
		"Stable {{#RUNTIME_CONTEXT}}Omitted {{OMITTED_MESSAGES}} entries.{{/RUNTIME_CONTEXT}}\n{{CHAT_MESSAGES}}",
	)
	const frame = await prepareSystemContext({ settings, workspace: "/tmp", omittedMessages: 2 })
	expect(frame.render()).toBe(frame.render(3))
	expect(frame.runtime!()).toBe("Omitted 2 entries.")
	expect(frame.runtime!(3)).toBe("Omitted 5 entries.")
})

it("keeps permitted guidance stable while TODOs, events and the note become empty or populated", async () => {
	const todos = await import("../todos/context")
	const events = await import("../events/context")
	const todo = vi
		.spyOn(todos, "todoContext")
		.mockReturnValueOnce("")
		.mockReturnValueOnce("TODO_ENTRY")
		.mockReturnValueOnce("")
	const event = vi
		.spyOn(events, "formatEventContext")
		.mockResolvedValueOnce(null)
		.mockResolvedValueOnce("EVENT_ENTRY")
		.mockResolvedValueOnce(null)
	try {
		fixtureSession(chatStore(), "stable-state")
		const input = { settings, workspace: "/tmp", sessionId: "stable-state" }
		const empty = await prepareSystemContext({ ...input, workingMemory: '{"content":""}' })
		const filled = await prepareSystemContext({ ...input, workingMemory: '{"content":"NOTE_ENTRY"}' })
		const cleared = await prepareSystemContext({ ...input, workingMemory: '{"content":""}' })
		expect(filled.render()).toBe(empty.render())
		expect(cleared.render()).toBe(empty.render())
		for (const marker of ["TODO_ENTRY", "EVENT_ENTRY", "NOTE_ENTRY"]) {
			expect(filled.render()).not.toContain(marker)
			expect(filled.runtime!()).toContain(marker)
			expect(cleared.runtime!()).not.toContain(marker)
		}
		expect(empty.runtime!()).toContain("No open TODO reminders.")
		expect(empty.runtime!()).toContain("No calendar events included in this request.")
	} finally {
		todo.mockRestore()
		event.mockRestore()
	}
})

it.each(["chat", "inner_thought", "inner_autonomy"] as const)(
	"does not expose denied TODO or note guidance in %s",
	async (profile) => {
		const todo = vi.spyOn(await import("../todos/context"), "todoContext")
		const deniedSettings: Settings = {
			...settings,
			toolPermissions: {
				profiles: {
					[profile]: { default: "allow", tools: { todo_query: "deny", conversation_memory_read: "deny" } },
				},
			},
		}
		const exposure = createRunToolExposure({
			mcpLease: {
				handles: () => [],
				states: () => [],
				ensureConnected: () => Promise.resolve(null),
				release: () => Promise.resolve(),
			},
			mcpServers: [],
			permissionScope: { profile, settings: deniedSettings, sessionId: "denied-context" },
		})
		try {
			const frame = await prepareSystemContext({
				settings: deniedSettings,
				workspace: "/tmp",
				sessionId: "denied-context",
				exposure,
				workingMemory: "PRIVATE_NOTE_MARKER",
			})
			expect(frame.render()).not.toContain("Things I wanted to remember")
			expect(frame.render()).not.toContain("File-based conversation memory")
			expect(frame.runtime!()).not.toContain("PRIVATE_NOTE_MARKER")
			expect(frame.runtime!()).not.toContain("Shared TODO reminders")
			expect(todo).not.toHaveBeenCalled()
		} finally {
			todo.mockRestore()
		}
	},
)

it("keeps note guidance available to a permitted scoped tool request even without note contents", async () => {
	const exposure = createRunToolExposure({
		mcpLease: {
			handles: () => [],
			states: () => [],
			ensureConnected: () => Promise.resolve(null),
			release: () => Promise.resolve(),
		},
		mcpServers: [],
		permissionScope: { profile: "chat", settings, sessionId: "scoped-tool-context" },
	})
	const input = { kind: "tool" as const, settings, workspace: "/tmp", exposure }
	const empty = await prepareSystemContext({ ...input, workingMemory: "" })
	const filled = await prepareSystemContext({ ...input, workingMemory: "TOOL_NOTE_MARKER" })
	expect(empty.render()).toContain("File-based conversation memory")
	expect(empty.render()).not.toContain("Things I wanted to remember")
	expect(empty.render()).not.toContain("# Events")
	expect(filled.render()).toBe(empty.render())
	expect(filled.runtime!()).toContain("TOOL_NOTE_MARKER")
	expect(empty.runtime!()).toContain("No conversation note included in this request.")
})

it("uses the next template on successive generations while preserving the prior frame and provenance", async () => {
	mkdirSync(CLARA_DIR, { recursive: true })
	writeFileSync(override, "First {{WORKSPACE}}\n{{CHAT_MESSAGES}}")
	const first = await prepareSystemContext({ settings, workspace: "/tmp" })
	const rendered = first.render()
	writeFileSync(override, "Other {{WORKSPACE}}\n{{CHAT_MESSAGES}}")
	const second = await prepareSystemContext({ settings, workspace: "/tmp" })
	expect(first.render()).toBe(rendered)
	expect(second.render()).toMatch(/^Other /)
	expect(first.template.kind).toBe("override")
	expect(second.template.sha256).not.toBe(first.template.sha256)
	rmSync(override)
	expect((await prepareSystemContext({ settings, workspace: "/tmp" })).template.kind).toBe("default")
})

it("keeps each profile's identity separate and does not load chat documents into tool prompts", async () => {
	for (const user of ["context-user-1", "context-user-2"]) {
		await saveIdentity("soul", `Soul of ${user}`, 0, user)
		await saveIdentity("user", `User of ${user}`, 0, user)
	}
	for (const user of ["context-user-1", "context-user-2"])
		await runWithUserContext(user, async () => {
			const frame = await prepareSystemContext({ settings, workspace: `/tmp/${user}` })
			expect(frame.render()).toContain(`Soul of ${user}`)
			expect(frame.render()).toContain(`User of ${user}`)
			const other = user === "context-user-1" ? "context-user-2" : "context-user-1"
			expect(frame.render()).not.toContain(`Soul of ${other}`)
			const tool = await prepareSystemContext({
				kind: "tool",
				settings,
				workspace: "/tmp/tool",
				toolsEnabled: false,
				additionalSystemPrompt: "Caller data instructions",
				playbookId: "fixture",
				playbookCwd: "/tmp/pipeline",
			})
			expect(tool.render()).toContain("Caller data instructions")
			expect(tool.render()).toContain("/tmp/pipeline")
			expect(tool.render()).not.toContain("SOUL")
			expect(tool.render()).not.toContain("Your inline shortcodes")
			expect(tool.render()).not.toContain("Available tool names")
		})
})

it("keeps generic autonomy free of USER context while user autonomy receives its own scoped guidance", async () => {
	await runWithUserContext("context-autonomy", async () => {
		await saveIdentity("soul", "Autonomy soul", 0, "context-autonomy")
		await saveIdentity("user", "Private user context", 0, "context-autonomy")
		for (const kind of ["generic", "user"]) {
			fixtureSession(chatStore(), kind)
			chatStore().update(kind, (chat) => {
				chat.metadata.meta.system = { kind: "autonomy", autonomyKind: kind, ownerUserId: "context-autonomy" }
			})
			const frame = await prepareSystemContext({ settings, workspace: "/tmp", sessionId: kind })
			expect(frame.render()).toContain("Autonomy soul")
			if (kind === "generic") {
				expect(frame.render()).not.toContain("Private user context")
				expect(frame.render()).not.toContain("Only act on pending reminders")
			} else {
				expect(frame.render()).toContain("Private user context")
				expect(frame.render()).toContain("Only act on pending reminders")
			}
		}
	})
})

it.each(["chat", "tool", "generic", "user", "worker"])(
	"projects only discovery entry points for %s, with operational schemas separate",
	async (mode) => {
		const sessionId = `discovery-${mode}`
		fixtureSession(chatStore(), sessionId)
		if (["generic", "user"].includes(mode))
			chatStore().update(sessionId, (chat) => {
				chat.metadata.meta.system = {
					kind: "autonomy",
					autonomyKind: mode as "generic" | "user",
					ownerUserId: "user-1",
				}
			})
		const exposure = createRunToolExposure({
			mcpLease: {
				handles: () => [],
				states: () => [],
				ensureConnected: () => Promise.resolve(null),
				release: () => Promise.resolve(),
			},
			mcpServers: [],
			permissionScope: {
				profile: "chat",
				settings: {
					toolPermissions: {
						profiles: { chat: { default: "allow", tools: {} } },
					},
				},
			},
		})
		const input = {
			kind: mode === "tool" ? ("tool" as const) : ("chat" as const),
			settings,
			workspace: "/tmp",
			sessionId,
			exposure,
		}
		for (const overrideTemplate of [false, true]) {
			if (overrideTemplate)
				writeFileSync(override, "My entry points: {{DISCOVERY_TOOL_NAMES}}\n{{CHAT_MESSAGES}}")
			const frame = await prepareSystemContext(input)
			const messages = [
				{ role: "system" as const, content: "" },
				{ role: "user" as const, content: "Original words" },
			]
			const original = structuredClone(messages)
			const request = {
				model: "test",
				messages: projectSystemContext(frame, messages, { tokenLimit: 50000 }).messages,
				tools: exposure.visibleTools(),
			}
			expect(request.messages[0].content).toContain('["tools_list"]')
			expect(request.messages[0].content).not.toContain('"event_query"')
			expect(request.messages[0].content).not.toContain('"generate_image"')
			expect(request.tools.map((t) => (t.type === "function" ? t.function.name : ""))).toEqual(["tools_list"])
			expect(messages).toEqual(original)
			expect(request.messages[1]).toEqual(original[1])
			expect((await prepareSystemContext({ ...input, toolsEnabled: false })).render()).not.toContain(
				'["tools_list"]',
			)
		}
	},
)

it("injects only the current topic, refreshes edits, and works with a custom autonomy template", async () => {
	const { writeTopic, deleteTopic } = await import("../autonomy/topics")
	const { ensureAutonomySession } = await import("../autonomy/sessions")
	const path = join(CLARA_DIR, "CONTEXT_SUBCONSCIOUS_AUTONOMY.md")
	await runWithUserContext("clara", async () => {
		writeTopic("garden.md", "# Garden\n\nSeeds and soil.\n", true)
		writeTopic("news.md", "# News\n\nStories to follow.\n", true)
		writeFileSync(path, "# Custom autonomy context\n\n{{CHAT_MESSAGES}}")
		try {
			const garden = ensureAutonomySession("generic", "clara", 1, chatStore(), undefined, "garden.md")
			const news = ensureAutonomySession("generic", "clara", 1, chatStore(), undefined, "news.md")
			const input = { settings, workspace: "/tmp" }
			const first = (await prepareSystemContext({ ...input, sessionId: garden })).render()
			expect(first).toContain("# Custom autonomy context")
			expect(first).toContain("# My subconscious topic — garden.md\n\n# Garden\n\nSeeds and soil.\n")
			expect(first).not.toContain("Stories to follow")
			const other = (await prepareSystemContext({ ...input, sessionId: news })).render()
			expect(other).toContain("Stories to follow")
			expect(other).not.toContain("Seeds and soil")
			writeTopic("garden.md", "A different garden question.", false)
			expect((await prepareSystemContext({ ...input, sessionId: garden })).render()).toContain(
				"A different garden question.",
			)
			deleteTopic("garden.md")
			expect((await prepareSystemContext({ ...input, sessionId: garden })).render()).not.toContain(
				"A different garden question.",
			)
			fixtureSession(chatStore(), "topic-foreground")
			expect((await prepareSystemContext({ ...input, sessionId: "topic-foreground" })).render()).not.toContain(
				"Stories to follow",
			)
		} finally {
			deleteTopic("garden.md")
			deleteTopic("news.md")
			rmSync(path, { force: true })
		}
	})
})
