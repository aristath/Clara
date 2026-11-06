import { restartTestCoreOwner } from "../../../server/test-core-owner"
import { describe, expect, it } from "vitest"
import { cookingQuery } from "./epicure"

describe("local Go cooking engine", () => {
	it("returns useful cooking evidence from all three models", async () => {
		const result = await cookingQuery("find_pairings", {
			ingredients: ["onion", "tomato", "basil"],
			candidate_query: "cheese",
			limit: 5,
		})
		expect(Object.keys(result.perspectives as object)).toEqual(["balanced", "chemistry", "recipe_context"])
		for (const rows of Object.values(result.perspectives as Record<string, { ingredient: string }[]>)) {
			expect(rows).toHaveLength(5)
			expect(rows.every((row) => row.ingredient.includes("cheese"))).toBe(true)
		}
		expect(result).not.toHaveProperty("consensus")
	})

	it("correlates concurrent requests without mixing responses", async () => {
		const inputs = ["rice", "chicken", "miso", "ginger", "tomato", "basil"]
		const results = await Promise.all(
			inputs.map((ingredient) => cookingQuery("neighbors", { ingredient, limit: 5 })),
		)
		expect(results.map((result) => result.ingredient)).toEqual(inputs)
	})
	it("accepts result counts and ingredient lists above the old policy caps", async () => {
		const result = await cookingQuery("neighbors", { ingredient: "rice", limit: 100 })
		expect(result.results).toHaveLength(100)
		const pairings = await cookingQuery("find_pairings", {
			ingredients: Array.from({ length: 12000 }, () => "rice"),
			limit: 60,
		})
		expect(pairings.ingredients).toEqual(["rice"])
		for (const rows of Object.values(pairings.perspectives as object)) expect(rows).toHaveLength(60)
	})
	it("returns useful failures and keeps the engine available after a rejected request", async () => {
		await expect(cookingQuery("neighbors", { ingredient: "pepper" })).rejects.toThrow(/Unknown ingredient/)
		await expect(cookingQuery("find_pairings", { ingredients: ["rice"], diet: "pescatarian" })).rejects.toThrow(
			/diet/,
		)
		expect((await cookingQuery("neighbors", { ingredient: "rice", limit: 1 })).results).toHaveLength(1)
	})
	it("isolates malformed arguments from another caller", async () => {
		const results = await Promise.allSettled([
			cookingQuery("find_pairings", { ingredients: "rice" }),
			cookingQuery("neighbors", { ingredient: "rice", limit: 2 }),
		])
		expect(results[0].status).toBe("rejected")
		expect(results[1].status).toBe("fulfilled")
		if (results[1].status === "fulfilled") expect(results[1].value.results).toHaveLength(2)
	})

	it("cancels one request without cancelling another caller", async () => {
		const controller = new AbortController()
		const cancelled = cookingQuery("ingredient_profile", { ingredient: "miso" }, controller.signal)
		const unaffected = cookingQuery("neighbors", { ingredient: "rice", limit: 2 })
		controller.abort()
		await expect(cancelled).rejects.toThrow(/cancelled/)
		expect((await unaffected).results).toHaveLength(2)
	})
	it("reloads its models after Core owner replacement", async () => {
		await restartTestCoreOwner()
		expect((await cookingQuery("neighbors", { ingredient: "rice", limit: 1 })).results).toHaveLength(1)
	})
})
