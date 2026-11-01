import { readFileSync } from "node:fs"
import { expect, it } from "vitest"
import * as recipes from "./recipes"
import { inlineActionToolName, inlineActionToolCorrection } from "./tool-corrections"
import { actionNeedsResult, continueAfterResult } from "./continuation"
import { withoutRuntimeObservations } from "./parser"

interface Operation {
	name: string
	args: unknown[]
	expected: { value?: unknown; error?: string }
}
const fixture = JSON.parse(readFileSync("packages/shortcodes/testdata/domain.json", "utf8")) as {
	operations: Operation[]
}
const functions = {
	...recipes,
	inlineActionToolName,
	inlineActionToolCorrection,
	actionNeedsResult,
	continueAfterResult,
	withoutRuntimeObservations,
}
it("matches the captured TypeScript domain results through the actual Go adapters", () => {
	for (const operation of fixture.operations) {
		const fn = functions[operation.name as keyof typeof functions]
		if (typeof fn !== "function") throw new Error(`Missing predecessor operation ${operation.name}`)
		let actual: Operation["expected"]
		try {
			const value: unknown = Reflect.apply(fn, undefined, operation.args)
			actual = { value: value ?? null }
		} catch (error) {
			actual = { error: error instanceof Error ? error.message : String(error) }
		}
		expect(actual, `${operation.name}(${JSON.stringify(operation.args)})`).toEqual(operation.expected)
	}
})

it("preserves signed-zero defaults and rejects nonfinite numeric values across the JSON boundary", () => {
	const prop = { type: "number" as const, default: -0, omit_if_default: true, valid_options: [-0] }
	expect(recipes.propertyAccepts(prop, 0)).toBe(false)
	expect(recipes.propertyAccepts(prop, -0)).toBe(true)
	const recipe = recipes.validateRecipe("number", {
		description: "numeric",
		has_content: false,
		tool_call: "target",
		props: { value: prop },
		tool_call_args: { value: "$props.value" },
	})
	expect(Object.is(recipe.props.value.default, -0)).toBe(true)
	expect(recipes.resolveArguments(recipe, { value: -0 }, "")).toEqual({})
	expect(recipes.resolveArguments(recipe, { value: 0 }, "")).toEqual({ value: 0 })
	const resolved = recipes.resolveProperties(recipe, { value: "-0" })
	expect(Object.is(resolved.props.value, -0)).toBe(true)
	expect(() =>
		recipes.validateRecipe("number", {
			...recipe,
			props: { value: { type: "number", default: Infinity, omit_if_default: true } },
		}),
	).toThrow("valid default")
	expect(recipes.propertyAccepts({ type: "number", default: null, omit_if_default: true }, NaN)).toBe(false)
})
