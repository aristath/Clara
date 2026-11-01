import { expect, it } from "vitest"
import { encodeGoValues, decodeGoValues } from "./go-values.ts"
it("preserves numeric semantics through JSON without interpreting user markers", () => {
	const input = {
		nested: [NaN, Infinity, -Infinity, -0],
		literal: JSON.parse('{"value":"Infinity","path":[],"__proto__":"NaN"}') as unknown,
	}
	const packed = encodeGoValues(input)
	const decoded = decodeGoValues(JSON.parse(JSON.stringify(packed)) as typeof packed)
	expect(decoded.nested).toEqual(input.nested)
	expect(Object.is((decoded.nested as number[])[3], -0)).toBe(true)
	expect(decoded.literal).toEqual(input.literal)
	expect(input.nested[0]).toBeNaN()
})
