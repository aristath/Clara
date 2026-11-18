import { describe, expect, it } from "vitest"
import { normalizePlaybookInputs, parsePlaybookInputs } from "./playbook-inputs.js"

describe("playbook input transport", () => {
	it("preserves nested references, null and JSON-looking strings", () => {
		const value = {
			sources: [{ session_id: "chat", message_id: 123 }],
			options: { flags: [true, null, 4] },
			account: "  literal\n",
			old: '[{"id":1}]',
		}
		expect(parsePlaybookInputs(JSON.stringify(value))).toEqual(value)
		const cycle: Record<string, unknown> = {}
		cycle.self = cycle
		expect(() => normalizePlaybookInputs(cycle)).toThrow("JSON value")
	})
	it("preserves native arrays through browser JSON input", () => {
		const entities = ["Mary", "Τζον", 'Dog "one"', "name\nwith newline"]
		const values = { prompt: "  Original scene\n  ", entities, empty: [], duration: 4, audio: false }
		expect(normalizePlaybookInputs(values)).toEqual(values)
		expect(parsePlaybookInputs(JSON.stringify(values))).toEqual(values)
	})
	it("distinguishes omitted inputs from explicit empty arrays", () => {
		expect(parsePlaybookInputs(" ")).toBeUndefined()
		expect(normalizePlaybookInputs({})).toEqual({})
		expect(normalizePlaybookInputs({ entities: [] })).toEqual({ entities: [] })
	})
	it.each([Infinity, undefined, () => undefined, new Date(), { bad: undefined }])(
		"rejects unsupported input values %j instead of coercing them",
		(value) => {
			expect(() => normalizePlaybookInputs({ entities: value })).toThrow("inputs.entities")
		},
	)
	it.each(["[]", "null", '"Clara"', "broken"])("rejects invalid run-form JSON %s", (value) => {
		expect(() => parsePlaybookInputs(value)).toThrow()
	})
})
