import { describe, expect, it } from "vitest"
import { normalizePlaybookInputs, parsePlaybookInputs, serializePlaybookInputs } from "./playbook-inputs"

describe("playbook input transport", () => {
	it("preserves nested references, null, strings and legacy encoded inputs", () => {
		const value = {
			sources: [{ session_id: "chat", message_id: 123 }],
			options: { flags: [true, null, 4] },
			account: "  literal\n",
			old: '[{"id":1}]',
		}
		expect(parsePlaybookInputs(JSON.stringify(value))).toEqual(value)
		const environment = serializePlaybookInputs(value)!
		expect(JSON.parse(environment.sources)).toEqual(value.sources)
		expect(JSON.parse(environment.options)).toEqual(value.options)
		expect(environment.account).toBe(value.account)
		expect(environment.old).toBe(value.old)
		const cycle: Record<string, unknown> = {}
		cycle.self = cycle
		expect(() => normalizePlaybookInputs(cycle)).toThrow("JSON value")
	})
	it("preserves native arrays through repeated normalization and the string environment", () => {
		const entities = ["Daphne", "Αριστείδης", 'Dog "one"', "name\nwith newline"]
		const values = { prompt: "  Original scene\n  ", entities, empty: [], duration: 4, audio: false }
		expect(normalizePlaybookInputs(values)).toEqual(values)
		const encoded = serializePlaybookInputs(values)!
		expect(normalizePlaybookInputs(encoded)).toEqual(encoded)
		expect(JSON.parse(encoded.entities)).toEqual(entities)
		expect(JSON.parse(encoded.empty)).toEqual([])
		expect(encoded).toMatchObject({ prompt: values.prompt, duration: "4", audio: "false" })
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
