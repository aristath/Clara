import { describe, expect, it } from "vitest"
import { SourceOutputGuard } from "./source-output"
const header = '[clara_source session_id="chat" message_id=999]\n'
function stream(text: string, size = 1) {
	const guard = new SourceOutputGuard()
	let output = ""
	for (let index = 0; index < text.length; index += size) output += guard.push(text.slice(index, index + size))
	return output + guard.finish()
}
describe("generated source header boundary", () => {
	it("removes repeated leading runtime lines across every split", () => {
		for (let size = 1; size <= header.length; size++)
			expect(stream(header + header + "Saved.\nLiteral " + header, size)).toBe("Saved.\nLiteral " + header)
	})
	it("handles reasoning, CRLF and an EOF-terminated header", () => {
		expect(stream("<think>Reasoning " + header + "</think>\n" + header + "Saved.")).toBe(
			"<think>Reasoning " + header + "</think>Saved.",
		)
		expect(stream(header.trimEnd())).toBe("")
		expect(stream(header.replace("\n", "\r\n") + "Saved.")).toBe("Saved.")
	})
	it.each([
		"```text\n" + header + "```",
		"> " + header,
		'"' + header + '"',
		"Here is " + header,
		"[clara_source broken]\n",
		"[clara_s",
		"<thi",
		"  literal\n",
	])("preserves literal or malformed text %s", (text) => {
		expect(stream(text)).toBe(text)
	})
	it("streams normal content immediately once the prefix is resolved", () => {
		const guard = new SourceOutputGuard()
		expect(guard.push("Hello")).toBe("Hello")
		expect(guard.push(header)).toBe(header)
	})
})
