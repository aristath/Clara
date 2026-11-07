import { describe, expect, it } from "vitest"
import { getBuiltinToolDefinitions } from "./registry"
import { testTool } from "./native-tool-test-support"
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
	return testTool(name)
}

async function execute(name: (typeof expectedNames)[number], args: Record<string, unknown>): Promise<ToolResult> {
	const result = await tool(name).execute(args)
	if (typeof result === "string") throw new Error(`${name} returned an unexpected result`)
	return result
}

describe("cooking tools", () => {
	it("exposes the complete local sous-chef surface", () => {
		const cookingTools = getBuiltinToolDefinitions().flatMap((entry) =>
			entry.type === "function" && entry.function.name.startsWith("cooking_")
				? [testTool(entry.function.name)]
				: [],
		)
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

	it("searches ingredients and returns model provenance", async () => {
		const result = await execute("cooking_ingredient_search", { query: "eggplant", limit: 5, unused: undefined })
		expect(result.ok).toBe(true)
		const results = result.data?.results as { name: string }[]
		const model = result.data?.model as { local: boolean; vocabularySize: number }
		expect(results[0]?.name).toBe("eggplant")
		expect(model).toMatchObject({ local: true, vocabularySize: 1790 })
	})

	it("supports constrained multi-model pairing discovery", async () => {
		const result = await execute("cooking_find_pairings", {
			ingredients: ["tomato", "basil"],
			perspective: "all",
			diet: "vegan",
			exclude_ingredients: ["garlic"],
			limit: 6,
		})
		expect(result.ok).toBe(true)
		expect(result.data?.ingredients).toEqual(["tomato", "basil"])
		expect(Object.keys(result.data?.perspectives as object)).toHaveLength(3)
		const singleModel = await execute("cooking_find_pairings", {
			ingredients: ["miso"],
			perspective: "core",
			limit: 2,
		})
		expect(singleModel.data?.perspective).toBe("balanced")
		expect(singleModel.data).not.toHaveProperty("consensus")
	})

	it("runs every chef operation through validated tool arguments", async () => {
		const calls: [(typeof expectedNames)[number], Record<string, unknown>][] = [
			["cooking_ingredient_profile", { ingredient: "miso" }],
			["cooking_neighbors", { ingredient: "chicken", perspective: "chemistry", limit: 3 }],
			["cooking_pairing_score", { ingredient_a: "tomato", ingredient_b: "basil" }],
			["cooking_dish_analysis", { ingredients: ["tomato", "basil", "mozzarella_cheese"], limit: 4 }],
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
			expect((await execute(name, args)).ok).toBe(true)
		}
	})

	it("pages dish pairs while retaining the full summary using canonical ingredients", async () => {
		const args = { ingredients: ["scallion", "rice", "garlic"], pair_limit: 2 }
		const first = (await execute("cooking_dish_analysis", args)).data
		const second = (await execute("cooking_dish_analysis", { ...args, pair_offset: 2 })).data
		expect(first?.ingredients).toEqual(["scallion", "rice", "garlic"])
		expect(first?.pairs).toHaveLength(2)
		expect(first?.pairsPage).toMatchObject({ offset: 0, limit: 2, total: 3, nextOffset: 2 })
		expect(second?.pairs).toHaveLength(1)
		expect(second?.pairsPage).toMatchObject({ offset: 2, total: 3, nextOffset: null })
		expect(second?.perspectives).toEqual(first?.perspectives)
	})

	it("evaluates explicit candidates and supports upstream preparation matching", async () => {
		const result = await execute("cooking_find_pairings", {
			ingredients: ["fresh minced ginger", "rice"],
			candidates: ["tofu", "chicken", "miso"],
			limit: 3,
		})
		expect(result.data?.ingredients).toEqual(["ginger", "rice"])
		for (const rows of Object.values(result.data?.perspectives as Record<string, { ingredient: string }[]>)) {
			expect(rows).toHaveLength(3)
			expect(rows.every((row) => ["tofu", "chicken", "miso"].includes(row.ingredient))).toBe(true)
		}
	})

	it("rejects unsupported ingredient wording instead of guessing", async () => {
		for (const ingredient of ["scallions", "aubergine", "gigner"]) {
			await expect(execute("cooking_neighbors", { ingredient })).rejects.toThrow(/Unknown ingredient/)
		}
		const result = await execute("cooking_ingredient_search", { query: "scallion" })
		expect((result.data?.results as { name: string }[]).map((row) => row.name)).toEqual([
			"scallion",
			"scallion_oil",
		])
	})

	it("rejects malformed arguments through the Go boundary", async () => {
		const invalid: [(typeof expectedNames)[number], Record<string, unknown>][] = [
			["cooking_neighbors", { ingredient: "miso", perspective: "magic" }],
			["cooking_find_pairings", { ingredients: { invalid: "miso" } }],
			["cooking_find_pairings", { ingredients: ["miso"], diet: "pescatarian" }],
			["cooking_morph", { seed: "rice", target: { kind: "direction" }, angle_degrees: 30 }],
			[
				"cooking_compare_targets",
				{ target_a: { kind: "flavour", name: "sweet" }, target_b: { kind: "ingredient", name: "lemon" } },
			],
			["cooking_closest_modes", { ingredient: "miso", kind: "cluster" }],
			["cooking_ingredient_search", { query: "pepper", limit: 0 }],
		]
		for (const [name, args] of invalid) await expect(execute(name, args)).rejects.toThrow()
	})
	it("preserves the registry's normalization of equivalent single-ingredient arrays", async () => {
		expect(await execute("cooking_find_pairings", { ingredients: "miso", limit: 3 })).toEqual(
			await execute("cooking_find_pairings", { ingredients: ["miso"], limit: 3 }),
		)
	})
	it("allows geometric rotations beyond the former 90-degree policy cutoff", async () => {
		expect(
			(
				await execute("cooking_morph", {
					seed: "rice",
					target: { kind: "ingredient", name: "lemon" },
					angle_degrees: 120,
				})
			).ok,
		).toBe(true)
	})
})
