import { describe, expect, it } from "vitest"
import { normalizePlaybookInputs, parsePlaybookInputs } from "./playbook-inputs"

describe("playbook input transport", () => {
	it("preserves native arrays through repeated normalization and the string environment", () => {
		const entities = ["Daphne", "Αριστείδης", 'Dog "one"', "name\nwith newline"]
		const values = { prompt: "  Original scene\n  ", entities, empty: [], duration: 4, audio: false }
		const encoded = normalizePlaybookInputs(values)!
		expect(normalizePlaybookInputs(encoded)).toEqual(encoded)
		expect(JSON.parse(encoded.entities)).toEqual(entities)
		expect(JSON.parse(encoded.empty)).toEqual([])
		expect(encoded).toMatchObject({ prompt: values.prompt, duration: "4", audio: "false" })
		expect(parsePlaybookInputs(JSON.stringify(values))).toEqual(values)
	})
	it("distinguishes omitted inputs from explicit empty arrays", () => {
		expect(parsePlaybookInputs(" ")).toBeUndefined()
		expect(normalizePlaybookInputs({})).toEqual({})
		expect(normalizePlaybookInputs({ entities: [] })).toEqual({ entities: "[]" })
	})
	it.each([{}, [1], [true], ["Clara", null], [["Clara"]], { id: "Clara" }, Infinity, undefined])(
		"rejects unsupported input values %j instead of coercing them",
		(value) => {
			expect(() => normalizePlaybookInputs({ entities: value })).toThrow("inputs.entities")
		},
	)
	it.each(["[]", "null", '"Clara"', '{"entities":[1]}', "broken"])("rejects invalid run-form JSON %s", (value) => {
		expect(() => parsePlaybookInputs(value)).toThrow()
	})
})
