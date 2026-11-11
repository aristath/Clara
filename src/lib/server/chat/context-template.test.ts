import { afterEach, describe, expect, it } from "vitest"
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { appRoot } from "../core/app-root"
import { compileContextTemplate, CONTEXT_PLACEHOLDERS, loadContextTemplate } from "./context-template"
import { projectSystemContext, createSystemContextFrame } from "./system-context"
import { withMessageReference } from "./message-projection"
import { modelTestClient } from "../llm/http-test-support"
import { normalizeChatRequest, streamLoopProtectedChatCompletion } from "../llm/loop-protected-chat"
import { estimateRequestSafetyTokens } from "./context-budget"
import type OpenAI from "openai"

import { contextFrameFixture } from "./context-frame-test-support"

const source = { kind: "override" as const, path: "/fixture/CONTEXT.md", sha256: "fixture" }
const compile = (text: string) => compileContextTemplate(text, source)
const directories: string[] = []
afterEach(() => {
	for (const path of directories.splice(0)) rmSync(path, { recursive: true, force: true })
})

describe("context template contract", () => {
	it("selects one whole override, notices same-sized edits, and restores the shipped default after removal", () => {
		const root = mkdtempSync(join(tmpdir(), "context-template-"))
		directories.push(root)
		const app = join(root, "application"),
			data = join(root, "data")
		mkdirSync(join(app, "data"), { recursive: true })
		mkdirSync(data)
		writeFileSync(join(app, "data/CONTEXT.md"), "Default {{SOUL}}\n{{CHAT_MESSAGES}}")
		expect(loadContextTemplate(data, app).source.kind).toBe("default")
		writeFileSync(join(data, "CONTEXT.md"), "First {{SOUL}}\n{{CHAT_MESSAGES}}")
		const first = loadContextTemplate(data, app)
		writeFileSync(join(data, "CONTEXT.md"), "Other {{SOUL}}\n{{CHAT_MESSAGES}}")
		const second = loadContextTemplate(data, app)
		expect(first.render({ SOUL: "identity" })).toBe("First identity")
		expect(second.render({ SOUL: "identity" })).toBe("Other identity")
		expect(second.source.sha256).not.toBe(first.source.sha256)
		expect(first.source).toEqual({ ...first.source, kind: "override", path: join(data, "CONTEXT.md") })
		rmSync(join(data, "CONTEXT.md"))
		expect(loadContextTemplate(data, app).render({ SOUL: "identity" })).toBe("Default identity")
	})
	it("does not fall back when an existing override is invalid or unreadable", () => {
		const root = mkdtempSync(join(tmpdir(), "context-invalid-"))
		directories.push(root)
		writeFileSync(join(root, "CONTEXT.md"), "{{UNKNOWN}}\n{{CHAT_MESSAGES}}")
		expect(() => loadContextTemplate(root, appRoot())).toThrow(/CONTEXT.md:1: Unknown placeholder/)
		rmSync(join(root, "CONTEXT.md"))
		mkdirSync(join(root, "CONTEXT.md"))
		expect(() => loadContextTemplate(root, appRoot())).toThrow("Cannot read context template")
	})
	it("substitutes data once, keeps dollar sequences literal, and supports literal placeholder examples", () => {
		const text = compile("{{SOUL}}\n{{!UNKNOWN}} {{!CHAT_MESSAGES}}\n{{CHAT_MESSAGES}}")
		expect(text.render({ SOUL: "{{USER}} $& $1 {{#IS_CHAT}}" })).toBe(
			"{{USER}} $& $1 {{#IS_CHAT}}\n{{UNKNOWN}} {{CHAT_MESSAGES}}",
		)
	})
	it("uses optional sections only for value presence, validating even inactive branches", () => {
		const text = compile(
			"{{#IS_CHAT}}Chat {{#USER}}{{USER}}{{/USER}}{{/IS_CHAT}}{{^IS_CHAT}}Tool{{/IS_CHAT}}{{CHAT_MESSAGES}}",
		)
		expect(text.render({ IS_CHAT: true, USER: "User 1" })).toBe("Chat User 1")
		expect(text.render({ IS_CHAT: false })).toBe("Tool")
		expect(() => compile("{{#IS_CHAT}}{{UNKNOWN}}{{/IS_CHAT}}{{CHAT_MESSAGES}}")).toThrow("Unknown placeholder")
	})
	it.each([
		"{{AVAILABLE_TOOL_NAMES}}{{CHAT_MESSAGES}}",
		"{{DATE_TIME}}{{CHAT_MESSAGES}}",
		"{{CHAT_MESSAGES}}{{CHAT_MESSAGES}}",
		"{{#USER}}{{CHAT_MESSAGES}}{{/USER}}",
		"{{#USER}}unclosed {{CHAT_MESSAGES}}",
		"{{/USER}}{{CHAT_MESSAGES}}",
		"{{#USER}}{{/SOUL}}{{CHAT_MESSAGES}}",
		"{{ SOUL }}{{CHAT_MESSAGES}}",
		"{{YEAR + 1}}{{CHAT_MESSAGES}}",
		"{{SOUL}{{CHAT_MESSAGES}}",
	])("rejects invalid template structure: %s", (text) =>
		expect(() => compile(text)).toThrow("Invalid context template"),
	)
	it("documents the exact registry and supplies every shipped placeholder through a valid packaged template", () => {
		const guide = readFileSync(join(appRoot(), "docs/context.md"), "utf8")
		const documented = [...guide.matchAll(/^### `\{\{([A-Z_]+)\}\}`/gm)].map((m) => m[1])
		expect(documented.sort()).toEqual([...CONTEXT_PLACEHOLDERS].sort())
		const shipped = readFileSync(join(appRoot(), "data/CONTEXT.md"), "utf8")
		expect(compile(shipped).render({ IS_CHAT: true })).toContain("Your tools")
	})
	it("budgets the rendered header and preserves native tools, media and recollections without changing source bodies", () => {
		const frame = contextFrameFixture("Identity and runtime guidance", "", "", source)
		const call = withMessageReference(
			{
				role: "assistant",
				content: "Checking",
				tool_calls: [{ id: "call", type: "function", function: { name: "inspect", arguments: "{}" } }],
			},
			{ sessionId: "chat", messageId: 1 },
		)!
		const latest = withMessageReference(
			{
				role: "user",
				content: [
					{ type: "text", text: "Pasta" },
					{ type: "image_url", image_url: { url: "https://example.com/image.png" } },
				],
			},
			{ sessionId: "chat", messageId: 2 },
		)!
		const messages: OpenAI.Chat.ChatCompletionMessageParam[] = [
			{ role: "system", content: "" },
			call,
			{ role: "tool", tool_call_id: "call", content: "Result" },
			latest,
		]
		const original = structuredClone(messages.slice(1))
		const projected = projectSystemContext(frame, messages, {
			tokenLimit: 50000,
			recollections: new Map([[2, [{ id: "pasta", score: 0.9, content: "Full pasta memory" }]]]),
		})
		const request = normalizeChatRequest({ model: "test", stream: true, messages: projected.messages })
		expect(request.messages.map((m) => m.role)).toEqual(["system", "assistant", "tool", "user", "system"])
		expect(request.messages[2]).toMatchObject({ tool_call_id: "call", content: "Result" })
		expect(JSON.stringify(request.messages[4])).toContain("Full pasta memory")
		expect(structuredClone(messages.slice(1))).toEqual(original)
		expect(estimateRequestSafetyTokens(request.messages)).toBeLessThanOrEqual(projected.safetyTokens)
	})
	it("includes omission instructions in the final rolling-context budget", () => {
		const template = compile(
			"Instructions {{CHAT_MESSAGES}}{{#MESSAGE_RUNTIME}}{{#OMITTED_MESSAGES}}Omitted {{OMITTED_MESSAGES}} older entries.{{/OMITTED_MESSAGES}}{{/MESSAGE_RUNTIME}}",
		)
		const frame = createSystemContextFrame({ template: { text: template.text, source } })
		const result = projectSystemContext(
			frame,
			[
				{ role: "system", content: "" },
				{ role: "assistant", content: "word ".repeat(500) },
				{ role: "user", content: "Latest" },
			],
			{ tokenLimit: 350 },
		)
		expect(result.messages[0].content).not.toContain("Omitted")
		expect(result.messages.at(-1)?.content).toContain("Omitted 1 older entries")
		expect(result.messages.map((m) => m.role)).toEqual(["system", "user", "system"])
		expect(result.safetyTokens).toBeLessThan(350)
	})
})

it("renders editable new-thought guidance after history without retaining duplicate controls", () => {
	const template = compile(
		"Base {{CHAT_MESSAGES}}{{#NEW_THOUGHT}}{{#MESSAGE_CONTINUATION}}Private moment {{SESSION_ID}}{{/MESSAGE_CONTINUATION}}{{/NEW_THOUGHT}}",
	)
	const values = { NEW_THOUGHT: true, SESSION_ID: "chat" }
	expect(template.render(values)).toBe("Base")
	expect(template.render(values, "newThought")).toBe("Private moment chat")
	const frame = createSystemContextFrame({ template: { text: template.text, source }, values, newThought: true })
	const input: OpenAI.Chat.ChatCompletionMessageParam[] = [
		{ role: "system", content: "" },
		{ role: "user", content: "Hello" },
		{ role: "assistant", content: "Hello there" },
	]
	const first = projectSystemContext(frame, input, { tokenLimit: 5000 })
	expect(first.messages.at(-1)).toMatchObject({
		role: "system",
		name: "clara_control",
		content: "Private moment chat",
	})
	expect(first.sourceMessages).toHaveLength(3)
	const second = projectSystemContext(frame, first.sourceMessages, { tokenLimit: 5000 })
	expect(second.messages).toEqual(first.messages)
	expect(input[0].content).toBe("")
})

it("selects independent whole templates and overrides for each mode, without inheriting the foreground override", () => {
	const root = mkdtempSync(join(tmpdir(), "context-modes-"))
	directories.push(root)
	const files = {
		chat: "CONTEXT.md",
		subconscious: "CONTEXT_SUBCONSCIOUS.md",
		autonomy: "CONTEXT_SUBCONSCIOUS_AUTONOMY.md",
	} as const
	writeFileSync(join(root, "CONTEXT.md"), "Foreground override {{CHAT_MESSAGES}}")
	for (const mode of ["subconscious", "autonomy"] as const) {
		const shipped = loadContextTemplate(root, appRoot(), mode)
		expect(shipped.source.kind).toBe("default")
		expect(shipped.source.path.endsWith(files[mode])).toBe(true)
		expect(shipped.render({ IS_CHAT: true })).not.toContain("Foreground override")
		writeFileSync(join(root, files[mode]), `Own ${mode}: {{SOUL}} {{WORKING_MEMORY}} {{TODOS}}\n{{CHAT_MESSAGES}}`)
		expect(loadContextTemplate(root, appRoot(), mode).render({ SOUL: "Clara" })).toContain(`Own ${mode}: Clara`)
		expect(loadContextTemplate(root, appRoot()).render({})).toBe("Foreground override")
		writeFileSync(join(root, files[mode]), "{{UNKNOWN}} {{CHAT_MESSAGES}}")
		expect(() => loadContextTemplate(root, appRoot(), mode)).toThrow("Unknown placeholder")
	}
})

it("distinguishes a scheduled follow-up from the unchanged button cue only in trailing controls", () => {
	const template = compileContextTemplate(readFileSync(join(appRoot(), "data/CONTEXT.md"), "utf8"), source)
	const base = { IS_CHAT: true, NEW_THOUGHT: true }
	expect(template.render(base, "newThought")).toBe(
		"No new user message has arrived. Your previous generation has finished. Continue and generate a follow-up thought, a continuation.",
	)
	const follow = { ...base, FOLLOW_UP: true }
	expect(template.render(follow, "newThought")).toContain("You scheduled this follow-up yourself.")
	expect(template.render(follow)).not.toContain("You scheduled this follow-up yourself.")
	expect(template.render({ ...follow, NEW_THOUGHT: false }, "newThought")).toBe("")
})

it.each(["CONTEXT.md", "CONTEXT_SUBCONSCIOUS.md", "CONTEXT_SUBCONSCIOUS_AUTONOMY.md"])(
	"keeps %s's header stable across empty, populated and cleared current state",
	(file) => {
		const template = compile(readFileSync(join(appRoot(), "data", file), "utf8"))
		const base = {
			IS_CHAT: true,
			TOOLS_ENABLED: true,
			RUNTIME_CONTEXT: true,
			TODOS_AVAILABLE: true,
			EVENTS_AVAILABLE: true,
			WORKING_MEMORY_AVAILABLE: true,
			SESSION_ID: "chat",
			TODOS: "Previous TODO",
			EVENTS: "Previous event",
			ROOM: "Previous presence",
			WORKING_MEMORY: "Previous note",
			VOICE_PREFERENCES: "LISTENING_VALUE",
			OMITTED_MESSAGES: 12,
		}
		const populated = {
			...base,
			TODOS: "TODO_VALUE",
			EVENTS: "EVENT_VALUE",
			ROOM: "PRESENCE_AND_WEATHER_VALUE",
			WORKING_MEMORY: "NOTE_VALUE",
			VOICE_PREFERENCES: "LISTENING_VALUE",
			OMITTED_MESSAGES: 12,
		}
		expect(template.render(populated)).toBe(template.render(base))
		const runtime = template.render(populated, "runtime")
		for (const marker of ["TODO_VALUE", "EVENT_VALUE", "PRESENCE_AND_WEATHER_VALUE"])
			expect(runtime).toContain(marker)
		expect(template.render(populated, "conversationNote")).toContain("NOTE_VALUE")
		expect(runtime).toContain("12 older context entries")
		expect(runtime).not.toContain("LISTENING_VALUE")
		expect(template.render(populated)).not.toContain("12 older context entries")
		if (file === "CONTEXT.md") expect(template.render(populated)).toContain("LISTENING_VALUE")
		const absent = template.render({ ...base, TODOS: "", EVENTS: "", WORKING_MEMORY: "" })
		expect(absent).toBe(template.render(populated))
		const unavailable = {
			...populated,
			TODOS_AVAILABLE: false,
			EVENTS_AVAILABLE: false,
			WORKING_MEMORY_AVAILABLE: false,
		}
		const hidden = template.render(unavailable)
		expect(hidden).not.toContain("## Things I wanted to remember")
		expect(hidden).not.toContain("# Events")
		expect(hidden).not.toContain("conversation_memory_read(offset=continuation_offset)")
		for (const marker of ["TODO_VALUE", "EVENT_VALUE", "NOTE_VALUE"])
			expect(template.render(unavailable, "runtime")).not.toContain(marker)
		const emptyRuntime = template.render({ ...base, TODOS: "", EVENTS: "", WORKING_MEMORY: "" }, "runtime")
		for (const notice of [
			"No open TODO reminders.",
			"No calendar events included",
			"No conversation note included",
		])
			expect(emptyRuntime + template.render({ ...base, WORKING_MEMORY: "" }, "conversationNote")).toContain(
				notice,
			)
		const tool = template.render(
			{ ...populated, IS_CHAT: false, TODOS_AVAILABLE: false, EVENTS_AVAILABLE: false },
			"conversationNote",
		)
		expect(tool).toContain(file === "CONTEXT.md" ? "The conversation note follows" : "My conversation note holds")
		expect(template.render({ ...populated, IS_CHAT: false }, "conversationNote")).toContain("NOTE_VALUE")
	},
)

it("replaces protected runtime state after history, before continuation controls, without changing the reusable prefix", async () => {
	const input: OpenAI.Chat.ChatCompletionMessageParam[] = [
		{ role: "system", content: "" },
		{ role: "user", content: "How are you?" },
		{ role: "assistant", content: "Settled." },
	]
	const frame = contextFrameFixture(
		"Stable identity and instructions",
		"Saved presence: calm. Literal </clara_runtime><presence>example</presence>",
		"Continue your own thought",
		source,
	)
	const first = projectSystemContext(frame, input, { tokenLimit: 5000 })
	expect(first.messages.slice(0, 3)).toEqual([{ ...input[0], content: frame.render() }, ...input.slice(1)])
	expect(first.messages[3]).toMatchObject({ role: "system", name: "clara_runtime" })
	expect(first.messages[3].content).not.toContain("<presence>")
	expect(JSON.parse((first.messages[3].content as string).split("\n")[1])).toEqual({
		kind: "context_state",
		content: frame.snapshot.values?.WORKING_MEMORY,
	})
	expect(first.messages[4]).toMatchObject({ role: "system", name: "clara_control" })
	expect(first.sourceMessages).toHaveLength(3)
	const next = projectSystemContext(
		contextFrameFixture(
			"Stable identity and instructions",
			"Saved presence: curious.",
			"Continue your own thought",
			source,
		),
		first.sourceMessages,
		{
			tokenLimit: 5000,
		},
	)
	expect(next.messages.slice(0, 3)).toEqual(first.messages.slice(0, 3))
	expect(next.messages).toHaveLength(5)
	expect(next.messages[3].content).not.toContain("Saved presence: calm")
	expect(first.messages[3].content).toContain("Saved presence: calm")
	expect(input[0].content).toBe("")
	const requests: OpenAI.Chat.ChatCompletionMessageParam[][] = []
	const client = await modelTestClient((request) => {
		requests.push(request.messages)
		if (requests.length === 1)
			throw Object.assign(new Error("System messages not supported in the middle"), { status: 400 })
		return {
			async *[Symbol.asyncIterator]() {
				await Promise.resolve()
				yield { choices: [] }
			},
		}
	})
	for await (const part of streamLoopProtectedChatCompletion(client, {
		model: "fixture",
		stream: true,
		messages: next.messages,
	}))
		void part
	const fallback = requests[1]
	expect(fallback[3]).toMatchObject({ role: "user", name: "clara_runtime" })
	expect(fallback[3].content).toContain('"kind":"context_state"')
})

it("budgets current state and final omission counts without evicting them or retaining old snapshots", () => {
	const template = compile(
		"Stable {{CHAT_MESSAGES}}{{#MESSAGE_RUNTIME}}{{#OMITTED_MESSAGES}}Omitted {{OMITTED_MESSAGES}}. {{/OMITTED_MESSAGES}}{{WORKING_MEMORY}}{{/MESSAGE_RUNTIME}}",
	)
	const frame = createSystemContextFrame({
		template: { text: template.text, source },
		values: { RUNTIME_CONTEXT: true, WORKING_MEMORY: "Current note ".repeat(12) },
	})
	const input: OpenAI.Chat.ChatCompletionMessageParam[] = [
		{ role: "system", content: "" },
		{ role: "assistant", content: "Old discussion ".repeat(300) },
		{ role: "user", content: "Current question" },
	]
	const result = projectSystemContext(frame, input, { tokenLimit: 1000 })
	expect(result.messages.map((m) => m.role)).toEqual(["system", "user", "system"])
	expect(result.messages.at(-1)!.content).toContain("Omitted 1.")
	expect(result.messages.at(-1)!.content).toContain("Current note")
	expect(result.safetyTokens).toBeLessThan(1000)
	expect(result.safetyTokens).toBe(estimateRequestSafetyTokens(result.messages))
	expect(result.sourceMessages).toHaveLength(2)
	expect(() =>
		projectSystemContext(
			createSystemContextFrame({
				...frame.snapshot,
				values: { ...frame.snapshot.values, WORKING_MEMORY: "Too much current state ".repeat(1000) },
			}),
			input,
			{
				tokenLimit: 1000,
			},
		),
	).toThrow(/exceed/)
	const empty = projectSystemContext(contextFrameFixture("Stable", "", "", source), input, { tokenLimit: 5000 })
	expect(empty.messages).toHaveLength(3)
	const onlyOmissions = projectSystemContext(
		createSystemContextFrame({ ...frame.snapshot, values: { RUNTIME_CONTEXT: true } }),
		input,
		{
			tokenLimit: 1000,
		},
	)
	expect(onlyOmissions.messages.at(-1)!.content).toContain("Omitted 1.")
})
