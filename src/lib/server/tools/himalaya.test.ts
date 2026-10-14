import { describe, expect, it } from "vitest"
import { himalayaArgv, himalayaCommands, himalayaTools } from "./himalaya"
import { getBuiltinToolCatalog, getBuiltinToolDefinitions } from "./registry"

describe("focused Himalaya email catalog", () => {
	it("registers only ordinary email operations with described parameters", () => {
		expect(himalayaCommands).toHaveLength(19)
		const catalog = getBuiltinToolCatalog()
		const definitions = new Map(
			getBuiltinToolDefinitions().flatMap((d) =>
				d.type === "function" ? [[d.function.name, d.function] as const] : [],
			),
		)
		for (const command of himalayaCommands) {
			expect(catalog.find((item) => item.name === command.name)?.category).toMatch(/^Email/)
			const definition = definitions.get(command.name)!
			expect((definition.description ?? "").length).toBeGreaterThan(5)
			const properties = definition.parameters?.properties as Record<string, { description: string }>
			for (const arg of command.arguments)
				expect(properties[arg.property].description.length, command.name + ":" + arg.property).toBeGreaterThan(
					5,
				)
			for (const name of [
				"config",
				"backend",
				"log_level",
				"log_file",
				"stdin_base64",
				"background",
				"timeout_seconds",
				"cwd",
			])
				expect(properties).not.toHaveProperty(name)
		}
		expect(himalayaTools).toHaveLength(23)
		expect(new Set(himalayaTools.map((tool) => tool.name)).size).toBe(himalayaTools.length)
		expect(new Set(himalayaCommands.map((c) => c.path[0])).size).toBe(7)
		for (const name of [
			"himalaya_imap_raw",
			"himalaya_configure",
			"himalaya_message_add",
			"himalaya_flag_set",
			"himalaya_process_input",
			"himalaya_gmail_settings_imap_set",
		])
			expect(
				catalog.some((item) => item.name === name),
				name,
			).toBe(false)
		for (const name of [
			"himalaya_mailbox_create",
			"himalaya_mailbox_rename",
			"himalaya_mailbox_delete",
			"himalaya_message_tags_get",
			"himalaya_message_tags_update",
			"himalaya_message_tags_search",
		])
			expect(
				catalog.some((item) => item.name === name),
				name,
			).toBe(true)
	})
	it("handles opaque IDs, repeated flags, positional arrays, and numeric options", () => {
		const command = (name: string) => himalayaCommands.find((c) => c.name === name)!
		expect(
			himalayaArgv(command("himalaya_message_reply"), {
				id: "opaque.123",
				to: ['"Doe, Alice" <alice@example.invalid>', "bob@example.invalid"],
				body: "$HOME; `id`",
				json: false,
			}),
		).toEqual([
			"message",
			"reply",
			'--to="Doe, Alice" <alice@example.invalid>',
			"--to=bob@example.invalid",
			"--body=$HOME; `id`",
			"--",
			"opaque.123",
		])
		expect(himalayaArgv(command("himalaya_envelope_list"), { page: 2, page_size: 10 })).toContain("--page=2")
		expect(
			himalayaArgv(command("himalaya_message_move"), {
				from: "inbox",
				to: "archive",
				message_ids: ["-flag-like-id", "other"],
			}),
		).toEqual(["message", "move", "--json", "--from=inbox", "--to=archive", "--", "-flag-like-id", "other"])
	})
	it("rejects invalid types, missing required arguments, unknown options and enum values", () => {
		const read = himalayaCommands.find((c) => c.name === "himalaya_message_read")!
		expect(() => himalayaArgv(read, {})).toThrow("id is required")
		expect(() => himalayaArgv(read, { id: "x", shell: "rm" })).toThrow("Unknown argument")
		expect(() => himalayaArgv(read, { id: 12 })).toThrow("string")
		expect(() => himalayaArgv(read, { id: "x\0y" })).toThrow("NUL")
		expect(() => himalayaArgv(read, { id: "x", backend: "imaginary" })).toThrow("Unknown argument")
	})
})
