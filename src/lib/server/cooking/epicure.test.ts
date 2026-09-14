import { createHash } from "node:crypto"
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { createEpicureEngine } from "./epicure"

const engine = createEpicureEngine()
const temporaryDirectories: string[] = []

interface TestManifest {
	models: Record<string, { files: Record<string, string> }>
	metadata: { files: Record<string, string> }
}

afterEach(() => {
	for (const directory of temporaryDirectories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

function fixture(): string {
	const directory = mkdtempSync(join(tmpdir(), "clara-epicure-test-"))
	temporaryDirectories.push(directory)
	cpSync(join(process.cwd(), "data", "models", "epicure"), directory, { recursive: true })
	return directory
}

function rewriteArtifact(
	root: string,
	scope: "recipe_context" | "metadata",
	file: string,
	rewrite: (contents: Buffer) => Buffer,
): void {
	const path = join(root, scope === "metadata" ? "" : scope, file)
	const contents = rewrite(readFileSync(path))
	writeFileSync(path, contents)
	const manifestPath = join(root, "manifest.json")
	const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as TestManifest
	const files = scope === "metadata" ? manifest.metadata.files : manifest.models[scope].files
	files[file] = createHash("sha256").update(contents).digest("hex")
	writeFileSync(manifestPath, `${JSON.stringify(manifest, null, "\t")}\n`)
}

describe("local Epicure engine", () => {
	it("loads all three pinned siblings with their shared vocabulary", () => {
		const info = engine.info()
		expect(info.vocabularySize).toBe(1790)
		expect(info.dimensions).toBe(300)
		expect(info.perspectives.recipe_context).toMatchObject({ schema: "cooc", modes: 150 })
		expect(info.perspectives.balanced).toMatchObject({ schema: "core", modes: 193 })
		expect(info.perspectives.chemistry).toMatchObject({ schema: "chem", modes: 200 })
	})

	it("reproduces the published neighbours for every sibling", () => {
		expect(engine.neighbors("chicken", "recipe_context", 5).results.map((item) => item.ingredient)).toEqual([
			"garlic",
			"onion",
			"black_pepper",
			"turkey",
			"carrot",
		])
		expect(engine.neighbors("chicken", "balanced", 5).results.map((item) => item.ingredient)).toEqual([
			"pork",
			"beef",
			"chicken_broth",
			"peanut",
			"cream_of_chicken_soup",
		])
		expect(engine.neighbors("chicken", "chemistry", 5).results.map((item) => item.ingredient)).toEqual([
			"beef",
			"pork",
			"cream_of_chicken_soup",
			"buffalo_wing_sauce",
			"peanut",
		])
	})

	it("resolves normal cooking language and searches canonical ingredients", () => {
		expect(engine.resolveIngredient("Freshly minced ginger").name).toBe("ginger")
		expect(engine.resolveIngredient("chick peas").name).toBe("chickpea")
		expect(engine.searchIngredients("pepper", 10).map((item) => item.name)).toEqual(
			expect.arrayContaining(["black_pepper", "bell_pepper"]),
		)
		expect(engine.searchIngredients("garbanz", 1)[0]).toMatchObject({ name: "chickpea", method: "alias_search" })
		expect(engine.resolveIngredient("mozzarella chee").name).toBe("mozzarella_cheese")
		expect(() => engine.resolveIngredient("pepper")).toThrow(/Ambiguous ingredient/)
		expect(() => engine.resolveIngredient("definitely-not-food")).toThrow(/Unknown ingredient/)
	})

	it("rejects model dimensions that disagree with the pinned manifest", () => {
		const root = fixture()
		rewriteArtifact(root, "recipe_context", "config.json", (contents) =>
			Buffer.from(contents.toString("utf8").replace('"d_model": 300', '"d_model": 299')),
		)
		expect(() => createEpicureEngine(root).neighbors("rice", "recipe_context", 1)).toThrow(/dimensions/)
	})

	it("rejects a sibling with a different vocabulary order", () => {
		const root = fixture()
		rewriteArtifact(root, "recipe_context", "vocab.json", (contents) => {
			const vocab = JSON.parse(contents.toString("utf8")) as Record<string, number>
			const first = vocab.abalone
			vocab.abalone = vocab.abalone_mushroom
			vocab.abalone_mushroom = first
			return Buffer.from(`${JSON.stringify(vocab, null, 2)}\n`)
		})
		expect(() => createEpicureEngine(root).neighbors("rice", "recipe_context", 1)).toThrow(/vocabulary differs/)
	})

	it("rejects an embeddings tensor with an unexpected data type", () => {
		const root = fixture()
		rewriteArtifact(root, "recipe_context", "embeddings.safetensors", (contents) => {
			const changed = Buffer.from(contents)
			const headerLength = Number(changed.readBigUInt64LE(0))
			const header = changed.subarray(8, 8 + headerLength).toString("utf8")
			const offset = header.indexOf('"F32"')
			if (offset < 0) throw new Error("Fixture tensor dtype missing")
			changed.write('"F64"', 8 + offset, "utf8")
			return changed
		})
		expect(() => createEpicureEngine(root).neighbors("rice", "recipe_context", 1)).toThrow(/Unexpected Epicure/)
	})

	it("rejects invalid safetensors header and data bounds", () => {
		const headerRoot = fixture()
		rewriteArtifact(headerRoot, "recipe_context", "embeddings.safetensors", (contents) => {
			const changed = Buffer.from(contents)
			changed.writeBigUInt64LE(BigInt(changed.length + 1), 0)
			return changed
		})
		expect(() => createEpicureEngine(headerRoot).neighbors("rice", "recipe_context", 1)).toThrow(
			/Invalid safetensors header/,
		)

		const boundsRoot = fixture()
		rewriteArtifact(boundsRoot, "recipe_context", "embeddings.safetensors", (contents) =>
			Buffer.from(contents.toString("binary").replace("2148000", "2148001"), "binary"),
		)
		expect(() => createEpicureEngine(boundsRoot).neighbors("rice", "recipe_context", 1)).toThrow(
			/Invalid Epicure tensor bounds/,
		)
	})

	it("parses escaped CSV fields and a final row without a newline", () => {
		const root = fixture()
		rewriteArtifact(root, "metadata", "ingredient_tags.csv", (contents) =>
			Buffer.from(contents.toString("utf8").replace("Seafood,Seafood", '"Sea""food",Seafood').trimEnd()),
		)
		expect(createEpicureEngine(root).resolveIngredient("abalone").metadata.foodGroup).toBe('Sea"food')
	})

	it("conservatively corrects unsafe dietary tags from the upstream metadata", () => {
		expect(engine.resolveIngredient("alligator").metadata).toMatchObject({ isVegetarian: false, isVegan: false })
		expect(engine.resolveIngredient("fish sauce").metadata).toMatchObject({ isVegetarian: false, isVegan: false })
		expect(engine.resolveIngredient("camembert cheese").metadata).toMatchObject({
			isVegetarian: true,
			isVegan: false,
		})
		expect(engine.resolveIngredient("buttercream").metadata.isVegan).toBe(false)
		expect(engine.resolveIngredient("bechamel").metadata.isVegan).toBe(false)
		expect(engine.resolveIngredient("almond milk").metadata).toMatchObject({ isVegetarian: true, isVegan: true })
	})

	it("scores an exact pairing relative to both ingredients in all models", () => {
		const result = engine.pairingScore("tomato", "basil")
		expect(result.ingredients).toEqual(["tomato", "basil"])
		for (const score of Object.values(result.perspectives)) {
			expect(score.cosine).toBeGreaterThan(-1)
			expect(score.cosine).toBeLessThanOrEqual(1)
			expect(score.percentileFromA).toBeGreaterThanOrEqual(0)
			expect(score.percentileFromA).toBeLessThanOrEqual(100)
			expect(score.rankFromA).toBeGreaterThan(0)
		}
	})

	it("finds basket pairings with consensus, exclusions, and dietary filters", () => {
		const result = engine.findPairings(["tomato", "basil"], "all", 8, {
			diet: "vegan",
			excludeIngredients: ["garlic"],
			excludeGroups: ["Beverage"],
		})
		expect(Object.keys(result.perspectives)).toEqual(["recipe_context", "balanced", "chemistry"])
		expect(result.consensus).toHaveLength(8)
		for (const item of result.consensus) {
			expect(item.ingredient).not.toBe("garlic")
			expect(item.metadata.isVegan).toBe(true)
			expect(item.metadata.foodGroup).not.toBe("Beverage")
			expect(Object.keys(item.evidence)).toEqual(["recipe_context", "balanced", "chemistry"])
		}
	})

	it("analyses a dish as pairwise cohesion plus bridge suggestions", () => {
		const result = engine.analyzeDish(["tomato", "basil", "mozzarella_cheese"], 6)
		expect(result.ingredients).toEqual(["tomato", "basil", "mozzarella_cheese"])
		expect(result.pairs).toHaveLength(3)
		expect(result.perspectives.recipe_context.cohesion).toBeTypeOf("number")
		expect(result.bridgeSuggestions).toHaveLength(6)
		expect(result.bridgeSuggestions.every((item) => !result.ingredients.includes(item.ingredient))).toBe(true)
	})

	it("profiles one ingredient across metadata, cuisines, modes, and models", () => {
		const profile = engine.ingredientProfile("aubergine")
		expect(profile.ingredient).toBe("eggplant")
		expect(profile.metadata.foodGroup).toBe("Vegetable")
		expect(profile.perspectives.recipe_context.neighbors).toHaveLength(5)
		expect(profile.perspectives.balanced.closestModes).toHaveLength(3)
		expect(profile.perspectives.chemistry.cuisines.length).toBeGreaterThan(0)
	})

	it("morphs toward ingredients, cuisine directions, and learned modes", () => {
		const ingredient = engine.morph("rice", "balanced", { kind: "ingredient", name: "lemon" }, 30, 5)
		expect(ingredient.results).toHaveLength(5)
		expect(ingredient.target.kind).toBe("ingredient")
		expect(engine.morph("rice", "balanced", { kind: "ingredient", name: "rice" }, 30, 3).results).toHaveLength(3)

		const cuisine = engine.morph("rice", "balanced", { kind: "direction", name: "cuisine:South_Asian" }, 30, 5)
		expect(cuisine.results.map((item) => item.ingredient)).toEqual([
			"turmeric",
			"mustard_seed",
			"fenugreek_seed",
			"coriander",
			"cumin",
		])

		const target = engine.listTargets("balanced", "mode", "ferment", 1).targets[0]
		expect(target).toBeDefined()
		if (!target) throw new Error("Expected a fermentation mode")
		expect(engine.morph("cabbage", "balanced", { kind: "mode", name: target.id }, 20, 4).results).toHaveLength(4)
	})

	it("lists searchable targets and compares target geometry", () => {
		const directions = engine.listTargets("chemistry", "direction", "Mediterranean", 10)
		expect(directions.targets.some((target) => target.id === "cuisine:Mediterranean")).toBe(true)
		const modes = engine.closestModes("miso", "chemistry", "factor", 3)
		expect(modes.results).toHaveLength(3)
		const comparison = engine.compareTargets(
			"chemistry",
			{ kind: "direction", name: "Cuisine East Asian" },
			{ kind: "direction", name: "umami_score/East Asian umami mushrooms and seafood" },
		)
		expect(comparison.cosine).toBeGreaterThan(-1)
		expect(comparison.cosine).toBeLessThanOrEqual(1)
	})

	it("compares model perspectives and cuisine profiles without blending raw cosine scales", () => {
		const comparison = engine.comparePerspectives("saffron", 5)
		expect(comparison.perspectives.recipe_context).toHaveLength(5)
		expect(comparison.perspectives.balanced).toHaveLength(5)
		expect(comparison.perspectives.chemistry).toHaveLength(5)
		expect(comparison.consensus.length).toBeGreaterThan(0)
		expect(comparison.distinctive.recipe_context.length).toBeGreaterThan(0)

		const cuisines = engine.culturalProfile("miso")
		expect(cuisines.perspectives.recipe_context[0]?.direction).toMatch(/^cuisine:/)
		expect(cuisines.perspectives.chemistry[0]?.percentile).toBeGreaterThanOrEqual(0)
	})

	it("finds a real proximity-versus-direction Pareto frontier", () => {
		const result = engine.paretoNavigate(
			"miso",
			"balanced",
			{ kind: "direction", name: "cuisine:Mediterranean" },
			10,
		)
		expect(result.frontier.length).toBeGreaterThan(1)
		for (const item of result.frontier) {
			expect(item.seedSimilarity).toBeTypeOf("number")
			expect(item.targetAlignment).toBeTypeOf("number")
		}
	})
})
