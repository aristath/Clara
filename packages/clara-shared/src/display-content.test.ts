import { describe, expect, it } from "vitest"
import { normalizeDisplayContent } from "./display-content.ts"
import { formatToolCallTrace, formatToolResultTrace } from "./tool-trace.ts"
import type { MessageContent } from "./types.ts"
import { parseSegments } from "./segments.ts"

describe("historical display adapter", () => {
	it("preserves distinct historical results when only a later result has canonical metadata", () => {
		const display = normalizeDisplayContent({
			version: 2,
			parts: [
				{
					type: "text",
					text: formatToolResultTrace("search", "first") + formatToolResultTrace("search", "second"),
				},
				{ type: "tool_result", id: "second", name: "search", result: "second", isError: true },
			],
		})
		expect(display.parts.filter((part) => part.type === "tool_result")).toMatchObject([
			{ result: "first" },
			{ id: "second", result: "second", isError: true },
		])
	})

	it("preserves different call arguments and compares equivalent JSON without relying on key order", () => {
		const display = normalizeDisplayContent({
			version: 2,
			parts: [
				{
					type: "text",
					text:
						formatToolCallTrace("search", { q: "first" }) +
						formatToolCallTrace("search", { limit: 2, filter: { b: 2, a: 1 } }),
				},
				{ type: "tool_call", id: "second", name: "search", args: '{"filter":{"a":1,"b":2},"limit":2}' },
			],
		})
		expect(display.parts.filter((part) => part.type === "tool_call")).toMatchObject([
			{ args: { q: "first" } },
			{ id: "second", args: '{"filter":{"a":1,"b":2},"limit":2}' },
		])
	})

	it.each(["</think>Public answer", ""])(
		"keeps tool markers inside complete or unfinished reasoning (%s)",
		(tail) => {
			const reasoning = `Private before${formatToolResultTrace("search", "ok")}Private after[calling tools: search]`
			const content = normalizeDisplayContent(`<think>${reasoning}${tail}`)
			const segments = content.parts.flatMap((part) => (part.type === "text" ? parseSegments(part.text) : []))
			expect(segments.filter((part) => part.type === "think")).toEqual([{ type: "think", text: reasoning }])
			expect(
				segments
					.filter((part) => part.type === "text")
					.map((part) => part.text)
					.join(""),
			).toBe(tail ? "Public answer" : "")
			expect(content.parts.every((part) => part.type === "text")).toBe(true)
		},
	)

	it("fills in arguments for a payload-free legacy marker without duplicating its canonical call", () => {
		const content = normalizeDisplayContent({
			version: 2,
			parts: [
				{ type: "text", text: "[calling tools: search]" },
				{ type: "tool_call", id: "call", name: "search", args: { q: "one" } },
			],
		})
		expect(content.parts).toEqual([{ type: "tool_call", id: "call", name: "search", args: { q: "one" } }])
	})
	it("uses canonical metadata at the inline chronology while preserving unrelated tools and attachments", () => {
		const content: MessageContent = {
			version: 2,
			parts: [
				{
					type: "text",
					text: `**Before**${formatToolCallTrace("search", { q: "one" })}Between${formatToolResultTrace("search", "Error: failed")}After`,
				},
				{ type: "tool_call", id: "a", name: "search", args: { q: "one" } },
				{ type: "tool_result", id: "a", name: "search", result: "Error: failed", isError: true },
				{ type: "image", assetId: "picture", filename: "p.png", mimeType: "image/png" },
				{ type: "tool_result", id: "b", name: "other", result: "ok" },
			],
		}
		const before = JSON.stringify(content)
		const display = normalizeDisplayContent(content)
		expect(display.parts.map((part) => part.type)).toEqual([
			"text",
			"tool_call",
			"text",
			"tool_result",
			"text",
			"image",
			"tool_result",
		])
		expect(display.parts[3]).toMatchObject({ id: "a", isError: true })
		expect(display.parts.at(-1)).toMatchObject({ id: "b" })
		expect(JSON.stringify(content)).toBe(before)
		expect(normalizeDisplayContent(display)).toEqual(display)
	})

	it("distinguishes repeated tools by payload and retains every unmatched canonical call", () => {
		const display = normalizeDisplayContent({
			version: 2,
			parts: [
				{
					type: "text",
					text: formatToolCallTrace("search", { q: "two" }) + formatToolCallTrace("search", { q: "one" }),
				},
				{ type: "tool_call", id: "first", name: "search", args: { q: "one" } },
				{ type: "tool_call", id: "second", name: "search", args: { q: "two" } },
				{ type: "tool_call", id: "third", name: "search", args: { q: "three" } },
			],
		})
		expect(display.parts.filter((part) => part.type === "tool_call").map((part) => part.id)).toEqual([
			"second",
			"first",
			"third",
		])
	})

	it("renders text-only legacy tools and preserves malformed or incomplete traces", () => {
		const incomplete = "<!-- clara-tool-trace:start -->unclosed"
		const display = normalizeDisplayContent(
			`[calling tools: old]${formatToolResultTrace("old", "line with ``` fence")}${incomplete}`,
		)
		expect(display.parts.filter((part) => part.type === "tool_call" || part.type === "tool_result")).toMatchObject([
			{ type: "tool_call", name: "old" },
			{ type: "tool_result", result: "line with ``` fence" },
		])
		const tail = display.parts.at(-1)
		expect(tail?.type).toBe("text")
		if (tail?.type === "text") expect(tail.text).toContain(incomplete)
	})
})
