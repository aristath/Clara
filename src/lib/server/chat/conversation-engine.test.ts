import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { describe, expect, it } from "vitest"
import { conversationQuery } from "./conversation-engine"
import { searchPreviousChats } from "./search"
import type { FileChatStore } from "./file-store"
import type { Settings } from "@clara/shared"

interface PredecessorCase {
	op: string
	input: Record<string, unknown>
	value?: unknown
	error?: string
}
const cases = JSON.parse(
	readFileSync(resolve("packages/conversations/testdata/predecessor.json"), "utf8"),
) as PredecessorCase[]

describe("Go conversation engine predecessor parity", () => {
	for (const [index, fixture] of cases.entries())
		it(`${index}: ${fixture.op}`, () => {
			const request = { ...fixture.input, op: fixture.op }
			if (fixture.error !== undefined) expect(() => conversationQuery(request)).toThrow(fixture.error)
			else expect(conversationQuery(request)).toEqual(fixture.value)
		})
})

it("returns empty searches without inspecting conversation storage", async () => {
	const files = {
		list: () => {
			throw new Error("must not read storage")
		},
	} as unknown as FileChatStore
	expect(await searchPreviousChats({} as Settings, "?!", { files })).toEqual([])
})

it("keeps large Unicode responses intact across the pipe boundary", () => {
	const text = "🌿\u2028\u2029\n".repeat(20000)
	expect(
		conversationQuery({
			op: "search-text",
			content: { version: 1, parts: [{ type: "text", text }] },
			role: "user",
		}),
	).toBe(text)
})

it("preserves the predecessor's UTF-16 literal-search offsets and snippets", () => {
	const text = "🙂α".repeat(100) + " ΟΣ İstanbul target 🌿 " + "tail ".repeat(80)
	for (const query of ["ΟΣ", "İSTANBUL", "target", "🌿", "missing"]) {
		const normalized = query.toLocaleLowerCase(),
			lower = text.toLocaleLowerCase()
		const expected: { offset: number; text: string }[] = []
		let start = 0
		while (expected.length < 20) {
			const index = lower.indexOf(normalized, start)
			if (index < 0) break
			const from = Math.max(0, index - 160)
			expected.push({
				offset: [...text.slice(0, from)].length,
				text: text.slice(from, index + normalized.length + 240),
			})
			start = index + Math.max(1, normalized.length)
		}
		expect(conversationQuery({ op: "file-search", text, query, limit: 20 })).toEqual(expected)
	}
})

it("preserves JavaScript's reserved-marker escaping after every line separator", () => {
	const base = structuredClone(cases.find((fixture) => fixture.op === "serialize")!.input.chat) as {
		messages: { content: unknown }[]
	}
	for (const separator of ["\n", "\r", "\u2028", "\u2029"]) {
		const text = `before${separator}<!-- clara:message -->\n{}\n${separator}\\<!-- clara:part -->`
		base.messages[0].content = { version: 1, parts: [{ type: "text", text }] }
		const encoded = conversationQuery<string>({ op: "serialize", chat: base })
		expect(encoded).toContain(text.replace(/^(\\*)<!-- clara:/gm, "\\$1<!-- clara:"))
		const decoded = conversationQuery<{ messages: { content: { parts: { text: string }[] } }[] }>({
			op: "parse",
			text: encoded,
		})
		expect(decoded.messages[0].content.parts[0].text).toBe(text)
	}
})
