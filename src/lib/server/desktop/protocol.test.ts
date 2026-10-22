import { expect, it } from "vitest"
import { GuacamoleParser, instruction } from "./protocol"

it("decodes fragmented instructions including Unicode, empty elements and delimiters in content", () => {
	const messages: string[][] = []
	const parser = new GuacamoleParser((parts) => messages.push(parts))
	const data = instruction("clipboard", "🍝 café,;", "") + instruction("sync", "123")
	for (const character of data.split("")) parser.push(character)
	expect(messages).toEqual([
		["clipboard", "🍝 café,;", ""],
		["sync", "123"],
	])
})
it.each(["x.key;", "1.a!", "99999999.a;", "1048577.a;"])("rejects invalid or unbounded instructions %s", (value) => {
	expect(() => new GuacamoleParser(() => undefined).push(value)).toThrow()
})
