import { afterEach, describe, expect, it } from "vitest"
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { appRoot } from "../core/app-root"
import { compileContextTemplate, CONTEXT_PLACEHOLDERS, loadContextTemplate } from "./context-template"
import { projectSystemContext, type SystemContextFrame } from "./system-context"
import { withMessageReference } from "./message-projection"
import { normalizeChatRequest } from "../llm/loop-protected-chat"
import { estimateRequestSafetyTokens } from "./context-budget"
import type OpenAI from "openai"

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
		"No boundary",
		"{{AVAILABLE_TOOL_NAMES}}{{CHAT_MESSAGES}}",
		"{{DATE_TIME}}{{CHAT_MESSAGES}}",
		"{{CHAT_MESSAGES}}{{CHAT_MESSAGES}}",
		"{{CHAT_MESSAGES}}More text",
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
		expect(compile(shipped).render({ IS_CHAT: true })).toContain("Your inline actions")
	})
	it("budgets the rendered header and preserves native tools, media and recollections without changing source bodies", () => {
		const frame: SystemContextFrame = {
			template: source,
			shortcodes: [],
			render: () => "Identity and runtime guidance",
		}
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
			"Instructions {{#OMITTED_MESSAGES}}Omitted {{OMITTED_MESSAGES}} older entries.{{/OMITTED_MESSAGES}}{{CHAT_MESSAGES}}",
		)
		const frame: SystemContextFrame = {
			template: source,
			shortcodes: [],
			render: (n) => template.render({ OMITTED_MESSAGES: n ?? 0 }),
		}
		const result = projectSystemContext(
			frame,
			[
				{ role: "system", content: "" },
				{ role: "assistant", content: "word ".repeat(500) },
				{ role: "user", content: "Latest" },
			],
			{ tokenLimit: 350 },
		)
		expect(result.messages[0].content).toContain("Omitted 1 older entries")
		expect(result.messages.map((m) => m.role)).toEqual(["system", "user"])
		expect(result.safetyTokens).toBeLessThan(350)
	})
})

it("renders editable new-thought guidance after history without retaining duplicate controls", () => {
	const template = compile("Base {{#NEW_THOUGHT}}Private moment {{SESSION_ID}}{{/NEW_THOUGHT}}{{CHAT_MESSAGES}}")
	const values = { NEW_THOUGHT: true, SESSION_ID: "chat" }
	expect(template.render(values)).toBe("Base")
	expect(template.render(values, "newThought")).toBe("Private moment chat")
	const frame: SystemContextFrame = {
		template: source,
		shortcodes: [],
		render: () => template.render(values),
		newThought: template.render(values, "newThought"),
	}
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
