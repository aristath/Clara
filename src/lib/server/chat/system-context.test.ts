import { afterEach, expect, it, vi } from "vitest"
import { mkdirSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { CLARA_DIR } from "../core/paths"
import { saveIdentity } from "../core/identity-test-support"
import { runWithUserContext } from "../core/users"
import { chatStore } from "./file-store"
import { fixtureSession } from "./file-test-support"
import { createRunToolExposure } from "./tool-exposure"
import { prepareSystemContext, projectSystemContext } from "./system-context"
import type { Settings } from "@clara/shared"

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

it.each(["chat", "inner_thought", "inner_autonomy"] as const)(
	"includes the complete image selection data and permitted image tools in the first %s request",
	async (profile) => {
		const exposure = createRunToolExposure({
			mcpServers: [],
			mcpLease: {
				handles: () => [],
				states: () => [],
				ensureConnected: () => Promise.resolve(null),
				release: () => Promise.resolve(),
			},
			permissionScope: {
				profile,
				settings: {
					toolPermissions: {
						profiles: {
							[profile]: { default: "allow", tools: { generate_image: "allow", edit_image: "allow" } },
						},
					},
				},
			},
		})
		const execute = vi.spyOn(exposure, "execute")
		const frame = await prepareSystemContext({ settings, workspace: "/tmp", exposure })
		const prompt = frame.render()
		for (const item of ["watercolor | ", "cel-anime | "]) expect(prompt).toContain(item)
		expect(prompt.split("watercolor | ")).toHaveLength(2)
		for (const raw of ["realism-engine |", "softwatercolor |", "Art Deco watercolor style", "Trigger:"])
			expect(prompt).not.toContain(raw)
		expect(exposure.visibleTools().map((tool) => (tool.type === "function" ? tool.function.name : ""))).toEqual(
			expect.arrayContaining(["generate_image", "edit_image"]),
		)
		expect(execute).not.toHaveBeenCalled()
		expect(
			(await prepareSystemContext({ settings, workspace: "/tmp", exposure, toolsEnabled: false })).render(),
		).not.toContain("watercolor | ")
	},
)

it("omits image selection data when both image tools are denied and keeps it for edit-only permission", async () => {
	for (const edit of ["allow", "deny"] as const) {
		const exposure = createRunToolExposure({
			mcpServers: [],
			mcpLease: {
				handles: () => [],
				states: () => [],
				ensureConnected: () => Promise.resolve(null),
				release: () => Promise.resolve(),
			},
			permissionScope: {
				profile: "chat",
				settings: {
					toolPermissions: {
						profiles: { chat: { default: "allow", tools: { generate_image: "deny", edit_image: edit } } },
					},
				},
			},
		})
		const prompt = (await prepareSystemContext({ settings, workspace: "/tmp", exposure })).render()
		expect(prompt.includes("watercolor | ")).toBe(edit === "allow")
	}
})

it("keeps complete image descriptions without silently shortening them", async () => {
	const { readImageRecipe } = await import("../integrations/image-recipes-test-support")
	const exposure = createRunToolExposure({
		mcpServers: [],
		mcpLease: {
			handles: () => [],
			states: () => [],
			ensureConnected: () => Promise.resolve(null),
			release: () => Promise.resolve(),
		},
		permissionScope: { profile: "chat", settings: {} },
	})
	const frame = await prepareSystemContext({ settings, workspace: "/tmp", exposure })
	const selected = projectSystemContext(
		frame,
		[
			{ role: "system", content: "" },
			{ role: "user", content: "Draw a fox." },
		],
		{
			tokenLimit: 50000,
			tools: exposure.visibleTools(),
		},
	)
	const header = selected.messages[0].content as string
	expect(header).toBe(frame.render())
	for (const choice of readImageRecipe().choices.krea) expect(header, choice.id).toContain(`${choice.id} | `)
	expect(selected.messages.findLast((message) => message.role === "user")).toMatchObject({
		role: "user",
		content: "Draw a fox.",
	})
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
		"Stable {{CHAT_MESSAGES}}{{#MESSAGE_RUNTIME}}Omitted {{OMITTED_MESSAGES}} entries.{{/MESSAGE_RUNTIME}}",
	)
	const frame = await prepareSystemContext({ settings, workspace: "/tmp", omittedMessages: 2 })
	expect(frame.render()).toBe(frame.render(3))
	expect(frame.runtime!()).toBe("Omitted 2 entries.")
	expect(frame.runtime!(3)).toBe("Omitted 5 entries.")
})

it("keeps permitted guidance stable while TODOs, events and the note become empty or populated", async () => {
	const todos = (await import("../todos/store")).getTodoHandle()
	const events = (await import("../events/store")).getEventHandle()
	let todoId: number | undefined, eventId: number | undefined
	try {
		fixtureSession(chatStore(), "stable-state")
		const input = { settings, workspace: "/tmp", sessionId: "stable-state" }
		const empty = await prepareSystemContext({ ...input, workingMemory: '{"content":""}' })
		todoId = (await todos.createItem({ title: "TODO_ENTRY", dueAt: new Date(Date.now() + 3600000).toISOString() }))
			.id
		eventId = (await events.createItem({ title: "EVENT_ENTRY", at: new Date(Date.now() + 3600000).toISOString() }))
			.id
		const filled = await prepareSystemContext({ ...input, workingMemory: '{"content":"NOTE_ENTRY"}' })
		todos.deleteItem(todoId)
		events.deleteItem(eventId)
		const cleared = await prepareSystemContext({ ...input, workingMemory: '{"content":""}' })
		expect(filled.render()).toBe(empty.render())
		expect(cleared.render()).toBe(empty.render())
		for (const marker of ["TODO_ENTRY", "EVENT_ENTRY", "NOTE_ENTRY"]) {
			expect(filled.render()).not.toContain(marker)
			expect(marker === "NOTE_ENTRY" ? filled.conversationNote!() : filled.runtime!()).toContain(marker)
			expect(cleared.runtime!() + cleared.conversationNote!()).not.toContain(marker)
		}
		expect(empty.runtime!()).toContain("No overdue reminders or reminders due in the next 24 hours.")
		expect(empty.runtime!()).toContain("No calendar events included in this request.")
	} finally {
		if (todoId !== undefined) todos.deleteItem(todoId)
		if (eventId !== undefined) events.deleteItem(eventId)
	}
})

it.each(["chat", "inner_thought", "inner_autonomy"] as const)(
	"does not expose denied TODO or note guidance in %s",
	async (profile) => {
		const sessionId = `denied-context-${profile}`
		fixtureSession(chatStore(), sessionId)
		const todo = await (await import("../todos/store")).getTodoHandle().createItem({ title: "DENIED_TODO_MARKER" })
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
			permissionScope: { profile, settings: deniedSettings, sessionId },
		})
		try {
			const frame = await prepareSystemContext({
				settings: deniedSettings,
				workspace: "/tmp",
				sessionId,
				exposure,
				workingMemory: "PRIVATE_NOTE_MARKER",
			})
			expect(frame.render()).not.toContain("Things I wanted to remember")
			expect(frame.render()).not.toContain("The conversation note holds")
			expect(frame.runtime!() + frame.conversationNote!()).not.toContain("PRIVATE_NOTE_MARKER")
			expect(frame.runtime!()).not.toContain("Shared TODO reminders")
			expect(frame.runtime!()).not.toContain("DENIED_TODO_MARKER")
		} finally {
			;(await import("../todos/store")).getTodoHandle().deleteItem(todo.id)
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
	expect(empty.conversationNote!()).toContain("The conversation note follows")
	expect(empty.render()).not.toContain("Things I wanted to remember")
	expect(empty.render()).not.toContain("# Events")
	expect(filled.render()).toBe(empty.render())
	expect(filled.conversationNote!()).toContain("TOOL_NOTE_MARKER")
	expect(empty.conversationNote!()).toContain("No conversation note included in this request.")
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
			expect(tool.render()).not.toContain("SOUL — identity")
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
	"projects permitted direct controls and discovery for %s, with schemas placed by CONTEXT",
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
			expect((request.messages[0].content as string).includes('"generate_image"')).toBe(
				!overrideTemplate || mode === "generic",
			)
			expect(request.tools.map((t) => (t.type === "function" ? t.function.name : ""))).toEqual([
				"tools_list",
				"presence_write",
				"display_status",
				"display_set",
				"display_attention",
				"generate_image",
				"edit_image",
			])
			expect(messages).toEqual(original)
			const userIndex = request.messages.findIndex((message) => message.role === "user")
			expect(request.messages[userIndex]).toEqual(original[1])
			if (frame.conversationNote!()) {
				expect(request.messages[1]).toMatchObject({ role: "system", name: "conversation_note" })
				expect(userIndex).toBe(2)
			} else expect(userIndex).toBe(1)
			expect((await prepareSystemContext({ ...input, toolsEnabled: false })).render()).not.toContain(
				'["tools_list"]',
			)
		}
	},
)

it("injects only the current topic, refreshes edits, and works with a custom autonomy template", async () => {
	const { writeTopic, deleteTopic } = await import("../autonomy/topics.test-support")
	const { ensureAutonomySession } = await import("../autonomy/sessions.test-support")
	const path = join(CLARA_DIR, "CONTEXT_SUBCONSCIOUS_AUTONOMY.md")
	await runWithUserContext("clara", async () => {
		writeTopic("garden.md", "# Garden\n\nSeeds and soil.\n", true)
		writeTopic("news.md", "# News\n\nStories to follow.\n", true)
		writeFileSync(
			path,
			"# Custom autonomy context\n\n{{#AUTONOMY_TOPIC}}# My subconscious topic — {{AUTONOMY_TOPIC_NAME}}\n\n{{AUTONOMY_TOPIC}}{{/AUTONOMY_TOPIC}}{{CHAT_MESSAGES}}",
		)
		try {
			const garden = ensureAutonomySession("generic", "clara", 1, chatStore(), undefined, "garden.md")
			const news = ensureAutonomySession("generic", "clara", 1, chatStore(), undefined, "news.md")
			const input = { settings, workspace: "/tmp" }
			const first = (await prepareSystemContext({ ...input, sessionId: garden })).render()
			expect(first).toContain("# Custom autonomy context")
			expect(first).toContain("# My subconscious topic — garden.md\n\n# Garden\n\nSeeds and soil.")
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

it("lets a live template choose image headings and placement, or omit the catalogue entirely", async () => {
	const exposure = createRunToolExposure({
		mcpServers: [],
		mcpLease: {
			handles: () => [],
			states: () => [],
			ensureConnected: () => Promise.resolve(null),
			release: () => Promise.resolve(),
		},
		permissionScope: { profile: "chat", settings: {} },
	})
	mkdirSync(CLARA_DIR, { recursive: true })
	writeFileSync(
		override,
		"My styles:\n{{IMAGE_STYLE_PRESETS}}\nMy models:\n{{IMAGE_MODELS}}{{#IMAGE_CONTENT_PRESETS}}\nContent:\n{{IMAGE_CONTENT_PRESETS}}{{/IMAGE_CONTENT_PRESETS}}{{#IMAGE_SCENE_PRESETS}}\nScenes:\n{{IMAGE_SCENE_PRESETS}}{{/IMAGE_SCENE_PRESETS}}\n{{CHAT_MESSAGES}}",
	)
	const frame = await prepareSystemContext({ settings, workspace: "/tmp", exposure })
	const prompt = frame.render()
	expect(prompt).toMatch(/^My styles:\nwatercolor \| /)
	expect(prompt.indexOf("cel-anime | ")).toBeLessThan(prompt.indexOf("My models:"))
	expect(prompt).toContain("krea | ")
	for (const hidden of ["Available image models and presets", "Content:", "Scenes:", "Trigger:"])
		expect(prompt).not.toContain(hidden)
	writeFileSync(override, "Only my own guidance.\n{{CHAT_MESSAGES}}")
	expect((await prepareSystemContext({ settings, workspace: "/tmp", exposure })).render()).toBe(
		"Only my own guidance.",
	)
	expect(frame.render()).toBe(prompt)
})
