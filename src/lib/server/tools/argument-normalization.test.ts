import { describe, expect, it } from "vitest"
import { normalizeToolArguments } from "./argument-normalization"

const schema = {
	type: "object",
	properties: {
		id: { type: "integer" },
		done: { type: "boolean" },
		label: { type: "string" },
		priority: { type: "string", enum: ["normal", "high"] },
		ids: { type: "array", items: { type: "integer" } },
		tags: { type: "array", items: { type: "string" } },
		metadata: { type: "object" },
		at: { anyOf: [{ type: "object", properties: { year: { type: "integer" } } }, { type: "null" }] },
	},
}

describe("tool argument normalization", () => {
	it("normalizes numbers, booleans, and enum capitalization while preserving free text", () => {
		expect(
			normalizeToolArguments({ id: " 61 ", done: "True", priority: " HIGH ", label: "  draft  " }, schema),
		).toEqual({ id: 61, done: true, priority: "high", label: "  draft  " })
		expect(normalizeToolArguments({ id: "+6.1e1", label: 61 }, schema)).toEqual({ id: 61, label: "61" })
	})

	it.each(["false", "False", " FALSE ", "no", "off", "0", 0])("keeps false representations false: %s", (done) => {
		expect(normalizeToolArguments({ done }, schema)).toEqual({ done: false })
	})

	it.each(["true", "True", "yes", "on", "1", 1])("accepts true representations: %s", (done) => {
		expect(normalizeToolArguments({ done }, schema)).toEqual({ done: true })
	})

	it("leaves ambiguous and invalid values for the existing validators", () => {
		for (const id of ["61abc", "", " ", "0x10", "Infinity", "NaN", "1e999", true, {}, [61]]) {
			expect(normalizeToolArguments({ id }, schema)).toEqual({ id })
		}
		for (const done of ["maybe", "", "2", 2, {}, []])
			expect(normalizeToolArguments({ done }, schema)).toEqual({ done })
		expect(normalizeToolArguments({ id: "1.5", priority: "huge" }, schema)).toEqual({ id: 1.5, priority: "huge" })
	})

	it("normalizes encoded containers, array elements, and clear singleton lists", () => {
		expect(normalizeToolArguments({ ids: '["61", "62"]', at: '{"year":"2026"}', tags: "work" }, schema)).toEqual({
			ids: [61, 62],
			at: { year: 2026 },
			tags: ["work"],
		})
		expect(normalizeToolArguments({ ids: "61", tags: '["work"]', at: null }, schema)).toEqual({
			ids: [61],
			tags: ["work"],
			at: null,
		})
		expect(normalizeToolArguments({ tags: "1e3" }, schema)).toEqual({ tags: ["1e3"] })
		expect(normalizeToolArguments({ ids: '["61"', at: '{"year":' }, schema)).toEqual({
			ids: '["61"',
			at: '{"year":',
		})
	})

	it("preserves opaque metadata, unknown fields, nulls, and caller-owned arguments", () => {
		const args = {
			metadata: { id: "007", done: "False", nested: ["61"] },
			extra: "True",
			at: { year: "2026" },
			done: null,
		}
		const original = structuredClone(args)
		expect(normalizeToolArguments(args, schema)).toEqual({ ...args, at: { year: 2026 } })
		expect(args).toEqual(original)
	})

	it("preserves JS-only values for the existing execution-host codecs", () => {
		const value = new Date("2026-11-06T06:00:00Z")
		const callback = () => "host callback"
		const args = { value, callback, missing: undefined, numbers: [NaN, Infinity, -0] }
		const normalized = normalizeToolArguments(args, { type: "object", properties: {} })
		expect(normalized.value).toBe(value)
		expect(normalized.callback).toBe(callback)
		expect(Object.hasOwn(normalized, "missing")).toBe(true)
		expect(normalized.numbers).toEqual([NaN, Infinity, -0])
	})

	it("preserves valid union representations and refuses conflicting conversions", () => {
		const unionSchema = {
			type: "object",
			properties: {
				id: { type: ["number", "string"] },
				flag: { anyOf: [{ type: "number" }, { type: "boolean" }] },
				state: {
					oneOf: [
						{ type: "string", enum: ["active"] },
						{ type: "string", enum: ["archived"] },
					],
				},
			},
		}
		expect(normalizeToolArguments({ id: "007", flag: "1", state: "ARCHIVED" }, unionSchema)).toEqual({
			id: "007",
			flag: "1",
			state: "archived",
		})
	})

	it("normalizes nested arrays and local schema references", () => {
		const referencedSchema = {
			type: "object",
			$defs: {
				step: { type: "object", properties: { timeout: { type: "number" }, enabled: { type: "boolean" } } },
			},
			properties: {
				steps: { type: "array", items: { $ref: "#/$defs/step" } },
				limits: { type: "object", additionalProperties: { type: "integer" } },
			},
		}
		expect(
			normalizeToolArguments(
				{ steps: [{ timeout: "0.5", enabled: "False" }], limits: { work: "10" } },
				referencedSchema,
			),
		).toEqual({ steps: [{ timeout: 0.5, enabled: false }], limits: { work: 10 } })
	})

	it("normalizes fields described across intersected schemas", () => {
		const combined = {
			allOf: [
				{ type: "object", properties: { id: { type: "integer" } } },
				{ type: "object", properties: { done: { type: "boolean" } } },
			],
		}
		expect(normalizeToolArguments({ id: "61", done: "False" }, combined)).toEqual({ id: 61, done: false })
	})
})
