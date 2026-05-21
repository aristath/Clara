import { describe, expect, it } from "vitest"
import { isSlashCommandName, parseSlashCommand } from "./slash-commands"

describe("slash commands", () => {
	it("ignores normal chat input", () => {
		expect(parseSlashCommand("hello")).toBeNull()
	})

	it("parses command names case-insensitively", () => {
		expect(parseSlashCommand(" /MODEL qwen ")).toEqual({ name: "model", args: ["qwen"] })
	})

	it("preserves quoted arguments", () => {
		expect(parseSlashCommand('/model "qwen 36"')).toEqual({ name: "model", args: ["qwen 36"] })
	})

	it("recognizes the supported commands", () => {
		expect(isSlashCommandName("compact")).toBe(true)
		expect(isSlashCommandName("unknown")).toBe(false)
	})
})

