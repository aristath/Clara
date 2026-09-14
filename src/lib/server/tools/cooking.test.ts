import { describe, expect, it } from "vitest"
import { cookingTools } from "./cooking"
import type { ToolResult } from "./types"

const expectedNames = [
	"cooking_ingredient_search",
	"cooking_ingredient_profile",
	"cooking_neighbors",
	"cooking_find_pairings",
	"cooking_pairing_score",
	"cooking_dish_analysis",
	"cooking_compare_perspectives",
	"cooking_morph",
	"cooking_pareto_navigate",
	"cooking_list_targets",
	"cooking_closest_modes",
	"cooking_cultural_profile",
	"cooking_compare_targets",
] as const

function tool(name: (typeof expectedNames)[number]) {
	const found = cookingTools.find((entry) => entry.name === name)
	if (!found) throw new Error(`${name} tool missing`)
	return found
}

function execute(name: (typeof expectedNames)[number], args: Record<string, unknown>): ToolResult {
	const value = tool(name).execute(args)
	if (value instanceof Promise || typeof value === "string") throw new Error(`${name} returned an unexpected result`)
	return value
}

describe("cooking tools", () => {
	it("exposes the complete local sous-chef surface", () => {
		expect(cookingTools.map((entry) => entry.name)).toEqual(expectedNames)
		for (const entry of cookingTools) {
			expect(entry.definition.type).toBe("function")
			if (entry.definition.type !== "function") throw new Error(`${entry.name} must be a function tool`)
			expect(entry.definition.function.description).toBe("")
			expect(entry.definition.function.parameters).toMatchObject({ type: "object" })
		}
		const dishDefinition = tool("cooking_dish_analysis").definition
		if (dishDefinition.type !== "function") throw new Error("Dish analysis must be a function tool")
		const properties = dishDefinition.function.parameters?.properties as Record<string, { minItems?: number }>
		expect(properties.ingredients).toMatchObject({ minItems: 2 })
	})

	it("searches ingredients and returns model provenance", () => {
		const result = execute("cooking_ingredient_search", { query: "aubergine", limit: 5 })
		expect(result.ok).toBe(true)
		const results = result.data?.results as { name: string }[]
		const model = result.data?.model as { local: boolean; vocabularySize: number }
		expect(results[0]?.name).toBe("eggplant")
		expect(model).toMatchObject({ local: true, vocabularySize: 1790 })
	})

	it("supports constrained multi-model pairing discovery", () => {
		const result = execute("cooking_find_pairings", {
			ingredients: ["tomato", "basil"],
			perspective: "all",
			diet: "vegan",
			exclude_ingredients: ["garlic"],
			limit: 6,
		})
		expect(result.ok).toBe(true)
		expect(result.data?.ingredients).toEqual(["tomato", "basil"])
		expect(Array.isArray(result.data?.consensus)).toBe(true)
		const singleModel = execute("cooking_find_pairings", { ingredients: ["miso"], perspective: "core", limit: 2 })
		expect(singleModel.data?.perspective).toBe("balanced")
		expect(singleModel.data?.consensus).toEqual([])
	})

	it("runs every chef operation through validated tool arguments", () => {
		const calls: [(typeof expectedNames)[number], Record<string, unknown>][] = [
			["cooking_ingredient_profile", { ingredient: "miso" }],
			["cooking_neighbors", { ingredient: "chicken", perspective: "chemistry", limit: 3 }],
			["cooking_pairing_score", { ingredient_a: "tomato", ingredient_b: "basil" }],
			["cooking_dish_analysis", { ingredients: ["tomato", "basil", "mozzarella"], limit: 4 }],
			["cooking_compare_perspectives", { ingredient: "saffron", limit: 4 }],
			[
				"cooking_morph",
				{
					seed: "rice",
					perspective: "balanced",
					target: { kind: "direction", name: "cuisine:South_Asian" },
					angle_degrees: 30,
					limit: 5,
				},
			],
			[
				"cooking_pareto_navigate",
				{
					seed: "miso",
					perspective: "balanced",
					target: { kind: "direction", name: "cuisine:Mediterranean" },
					limit: 6,
				},
			],
			["cooking_list_targets", { perspective: "core", kind: "direction", query: "cuisine", limit: 5 }],
			["cooking_closest_modes", { ingredient: "miso", perspective: "chem", kind: "factor", limit: 3 }],
			["cooking_cultural_profile", { ingredient: "miso" }],
			[
				"cooking_compare_targets",
				{
					perspective: "chemistry",
					target_a: { kind: "direction", name: "cuisine:East_Asian" },
					target_b: { kind: "ingredient", name: "soy_sauce" },
				},
			],
		]
		for (const [name, args] of calls) {
			expect(execute(name, args).ok).toBe(true)
		}
	})

	it("rejects malformed perspectives, targets, lists, and numeric bounds", () => {
		expect(() => tool("cooking_neighbors").execute({ ingredient: "miso", perspective: "magic" })).toThrow()
		expect(() => tool("cooking_find_pairings").execute({ ingredients: "miso" })).toThrow()
		expect(() => execute("cooking_find_pairings", { ingredients: ["miso"], diet: "pescatarian" })).toThrow()
		expect(() =>
			tool("cooking_morph").execute({ seed: "rice", target: { kind: "direction" }, angle_degrees: 30 }),
		).toThrow()
		expect(() =>
			execute("cooking_morph", {
				seed: "rice",
				target: { kind: "ingredient", name: "lemon" },
				angle_degrees: 91,
			}),
		).toThrow()
		expect(() =>
			execute("cooking_compare_targets", {
				target_a: { kind: "flavour", name: "sweet" },
				target_b: { kind: "ingredient", name: "lemon" },
			}),
		).toThrow()
		expect(() => execute("cooking_closest_modes", { ingredient: "miso", kind: "cluster" })).toThrow()
		expect(() => tool("cooking_ingredient_search").execute({ query: "pepper", limit: 0 })).toThrow()
	})
})
