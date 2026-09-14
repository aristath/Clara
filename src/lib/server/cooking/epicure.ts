import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { appRoot } from "../core/app-root"

export const COOKING_PERSPECTIVES = ["recipe_context", "balanced", "chemistry"] as const
export type CookingPerspective = (typeof COOKING_PERSPECTIVES)[number]
export type CookingPerspectiveInput = CookingPerspective | "all"
export type CookingDiet = "any" | "vegetarian" | "vegan"
export interface CookingTarget {
	kind: "ingredient" | "direction" | "mode"
	name: string
}

export interface PairingFilters {
	diet?: CookingDiet
	includeGroups?: string[]
	excludeGroups?: string[]
	excludeIngredients?: string[]
}

interface ManifestModel {
	repository: string
	revision: string
	files: Record<string, string>
}

interface EpicureManifest {
	format: number
	dimensions: number
	vocabularySize: number
	models: Record<CookingPerspective, ManifestModel>
	metadata: { repository: string; revision: string; files: Record<string, string> }
}

interface EpicureConfig {
	schema: string
	d_model: number
	vocab_size: number
}

interface RawMode {
	mode_id: string
	kind: string
	property: string
	label: string
	n_members: number
	members: string[]
	pole: number[]
}

interface LoadedMode extends Omit<RawMode, "pole"> {
	pole: Float32Array
}

interface LoadedModel {
	perspective: CookingPerspective
	config: EpicureConfig
	names: string[]
	index: Map<string, number>
	embeddings: Float32Array
	modes: LoadedMode[]
	directions: Map<string, Float32Array>
}

export interface IngredientMetadata {
	foodGroup: string
	primaryCategory: string
	isVegetarian: boolean
	isVegan: boolean
	cuisineRegion: string | null
	novaLevel: number | null
}

export interface IngredientMatch {
	input: string
	name: string
	method: string
	confidence: number
	metadata: IngredientMetadata
}

interface RankedIngredient {
	ingredient: string
	score: number
	rank: number
	percentile: number
	metadata: IngredientMetadata
}

const EMPTY_METADATA: IngredientMetadata = {
	foodGroup: "Unknown",
	primaryCategory: "Unknown",
	isVegetarian: false,
	isVegan: false,
	cuisineRegion: null,
	novaLevel: null,
}

const MODIFIERS = new Set([
	"aged",
	"baby",
	"baked",
	"blanched",
	"boiled",
	"boneless",
	"braised",
	"canned",
	"chopped",
	"cold",
	"concentrated",
	"cooked",
	"crushed",
	"dark",
	"dehydrated",
	"diced",
	"dried",
	"fermented",
	"flaked",
	"fresh",
	"freshly",
	"fried",
	"frozen",
	"grated",
	"grilled",
	"ground",
	"hot",
	"lean",
	"light",
	"minced",
	"natural",
	"organic",
	"pickled",
	"plain",
	"poached",
	"powdered",
	"prepared",
	"pure",
	"raw",
	"roasted",
	"salted",
	"shredded",
	"skinless",
	"sliced",
	"smoked",
	"steamed",
	"sweetened",
	"toasted",
	"uncooked",
	"unsalted",
	"unsweetened",
	"warm",
	"whole",
	"young",
])

const COMMON_ALIASES: Record<string, string> = {
	aubergine: "eggplant",
	chick_pea: "chickpea",
	chick_peas: "chickpea",
	chickpeas: "chickpea",
	courgette: "zucchini",
	garbanzo: "chickpea",
	garbanzo_bean: "chickpea",
	garbanzo_beans: "chickpea",
	mozzarella: "mozzarella_cheese",
	scallion: "green_onion",
	scallions: "green_onion",
}

const ANIMAL_INGREDIENT_WORDS = new Set([
	"abalone",
	"alligator",
	"anchovy",
	"bacon",
	"beef",
	"bonito",
	"chicken",
	"clam",
	"cod",
	"crab",
	"eel",
	"fish",
	"gelatin",
	"goose",
	"ham",
	"horse",
	"lamb",
	"lobster",
	"meat",
	"mussel",
	"oyster",
	"pancetta",
	"pork",
	"prawn",
	"rabbit",
	"roe",
	"salmon",
	"sardine",
	"scallop",
	"seafood",
	"shrimp",
	"squid",
	"tallow",
	"tuna",
	"turkey",
	"veal",
	"venison",
	"worcestershire",
])

const ANIMAL_NAME_EXCEPTIONS = new Set([
	"crab_mushroom",
	"duck_sauce",
	"indian_gooseberry",
	"oyster_mushroom",
	"plant_based_ham",
	"vegetarian_oyster_sauce",
])

const NON_VEGAN_WORDS = new Set([
	"butter",
	"cheese",
	"cream",
	"egg",
	"ghee",
	"honey",
	"mayo",
	"mayonnaise",
	"milk",
	"whey",
	"yogurt",
	"yoghurt",
])
const NON_VEGAN_EXACT_NAMES = new Set(["bechamel", "buttercream"])
const VEGAN_DAIRY_NAME_EXCEPTIONS = new Set([
	"almond_milk",
	"butter_bean",
	"cashew_milk",
	"cocoa_butter",
	"coconut_milk",
	"cream_of_tartar",
	"hemp_milk",
	"oat_milk",
	"plant_based_cheese",
	"plant_based_cream",
	"rice_milk",
	"soy_milk",
])

const ROUND_DIGITS = 6

export class EpicureEngine {
	private readonly root: string
	private readonly manifest: EpicureManifest
	private readonly metadata: Map<string, IngredientMetadata>
	private readonly aliases: Map<string, string>
	private readonly models = new Map<CookingPerspective, LoadedModel>()
	private readonly names: string[]

	constructor(root = join(appRoot(), "data", "models", "epicure")) {
		this.root = root
		this.manifest = readJson<EpicureManifest>(join(root, "manifest.json"))
		if (this.manifest.format !== 1) throw new Error(`Unsupported Epicure manifest format ${this.manifest.format}`)
		this.verifyMetadataFiles()
		this.metadata = loadMetadata(join(root, "ingredient_tags.csv"))
		const vocab = readJson<Record<string, number>>(join(root, "balanced", "vocab.json"))
		this.names = namesFromVocab(vocab)
		this.aliases = loadAliases(join(root, "consolidated_nodes.csv"), this.names)
		for (const [alias, canonical] of Object.entries(COMMON_ALIASES))
			this.aliases.set(normalizeName(alias), canonical)
	}

	info() {
		const perspectives = Object.fromEntries(
			COOKING_PERSPECTIVES.map((perspective) => {
				const model = this.model(perspective)
				return [
					perspective,
					{
						schema: model.config.schema,
						modes: model.modes.length,
						directions: model.directions.size,
						repository: this.manifest.models[perspective].repository,
						revision: this.manifest.models[perspective].revision,
					},
				]
			}),
		)
		return {
			vocabularySize: this.manifest.vocabularySize,
			dimensions: this.manifest.dimensions,
			perspectives,
		}
	}

	resolveIngredient(input: string): IngredientMatch {
		const query = normalizeName(input)
		if (!query) throw new Error("Ingredient must not be blank")
		const exact = this.aliases.get(query)
		if (exact) return this.match(input, exact, query === normalizeName(exact) ? "vocabulary" : "alias", 1)

		const stripped = stripModifiers(query)
		const strippedMatch = this.aliases.get(stripped)
		if (strippedMatch) return this.match(input, strippedMatch, "modifiers_removed", 0.98)

		const suggestions = this.searchIngredients(input, 5)
		if (suggestions[0] && suggestions[0].confidence >= 0.72) {
			if (suggestions[1] && suggestions[0].confidence - suggestions[1].confidence < 0.05) {
				throw new Error(
					`Ambiguous ingredient "${input}". Closest matches: ${suggestions.map((item) => item.name).join(", ")}`,
				)
			}
			return { input, ...suggestions[0] }
		}
		const names = suggestions.map((item) => item.name).join(", ")
		throw new Error(`Unknown ingredient "${input}"${names ? `. Closest matches: ${names}` : ""}`)
	}

	searchIngredients(queryInput: string, limit: number): Omit<IngredientMatch, "input">[] {
		const query = normalizeName(queryInput)
		if (!query) return []
		const exact = this.aliases.get(query)
		const scored = new Map<string, { score: number; method: string }>()
		if (exact) scored.set(exact, { score: 1, method: query === normalizeName(exact) ? "vocabulary" : "alias" })

		for (const name of this.names) {
			const normalized = normalizeName(name)
			const score = ingredientSearchScore(query, normalized)
			if (score <= 0) continue
			const current = scored.get(name)
			if (!current || score > current.score) scored.set(name, { score, method: "search" })
		}
		for (const [alias, canonical] of this.aliases) {
			const score = ingredientSearchScore(query, alias) * 0.99
			const current = scored.get(canonical)
			if (score > 0 && (!current || score > current.score))
				scored.set(canonical, { score, method: "alias_search" })
		}

		return [...scored]
			.sort((a, b) => b[1].score - a[1].score || a[0].localeCompare(b[0]))
			.slice(0, limit)
			.map(([name, value]) => ({
				name,
				method: value.method,
				confidence: round(value.score),
				metadata: this.metadataFor(name),
			}))
	}

	neighbors(ingredientInput: string, perspective: CookingPerspective, limit: number) {
		const ingredient = this.resolveIngredient(ingredientInput)
		const model = this.model(perspective)
		const index = model.index.get(ingredient.name)!
		return {
			ingredient: ingredient.name,
			matchedBy: ingredient.method,
			perspective,
			results: this.rankVector(model, this.row(model, index), undefined, new Set([ingredient.name])).slice(
				0,
				limit,
			),
		}
	}

	pairingScore(aInput: string, bInput: string) {
		const a = this.resolveIngredient(aInput).name
		const b = this.resolveIngredient(bInput).name
		if (a === b) throw new Error("Pairing ingredients must be different")
		const perspectives = Object.fromEntries(
			COOKING_PERSPECTIVES.map((perspective) => {
				const model = this.model(perspective)
				const ai = model.index.get(a)!
				const bi = model.index.get(b)!
				const cosine = dotRows(model, ai, bi)
				return [perspective, { cosine: round(cosine), ...this.relativeRank(model, ai, bi, cosine) }]
			}),
		)
		return { ingredients: [a, b], perspectives }
	}

	findPairings(
		ingredientInputs: string[],
		perspective: CookingPerspectiveInput,
		limit: number,
		filters: PairingFilters = {},
	) {
		const ingredients = unique(ingredientInputs.map((input) => this.resolveIngredient(input).name))
		if (ingredients.length === 0) throw new Error("At least one ingredient is required")
		const excluded = new Set(ingredients)
		for (const input of filters.excludeIngredients ?? []) excluded.add(this.resolveIngredient(input).name)
		const selected = perspective === "all" ? COOKING_PERSPECTIVES : [perspective]
		const fullRankings = new Map<CookingPerspective, RankedIngredient[]>()
		for (const current of selected) {
			const model = this.model(current)
			const vector = centroid(ingredients.map((name) => this.row(model, model.index.get(name)!)))
			fullRankings.set(current, this.rankVector(model, vector, filters, excluded))
		}
		const perspectives = Object.fromEntries(
			selected.map((current) => [current, fullRankings.get(current)!.slice(0, limit)]),
		)
		const consensus = perspective === "all" ? this.consensus(fullRankings, limit) : []
		return { ingredients, perspective, perspectives, consensus }
	}

	analyzeDish(ingredientInputs: string[], limit: number) {
		const ingredients = unique(ingredientInputs.map((input) => this.resolveIngredient(input).name))
		if (ingredients.length < 2) throw new Error("Dish analysis requires at least two different ingredients")
		const pairs: { ingredients: [string, string]; perspectives: Record<string, number> }[] = []
		for (let a = 0; a < ingredients.length; a += 1) {
			for (let b = a + 1; b < ingredients.length; b += 1) {
				const scores = Object.fromEntries(
					COOKING_PERSPECTIVES.map((perspective) => {
						const model = this.model(perspective)
						return [
							perspective,
							round(dotRows(model, model.index.get(ingredients[a])!, model.index.get(ingredients[b])!)),
						]
					}),
				)
				pairs.push({ ingredients: [ingredients[a], ingredients[b]], perspectives: scores })
			}
		}
		const perspectives = Object.fromEntries(
			COOKING_PERSPECTIVES.map((perspective) => {
				const ordered = [...pairs].sort((a, b) => a.perspectives[perspective] - b.perspectives[perspective])
				return [
					perspective,
					{
						cohesion: round(average(pairs.map((pair) => pair.perspectives[perspective]))),
						weakestPair: ordered[0],
						strongestPair: ordered.at(-1),
					},
				]
			}),
		)
		const bridges = this.findPairings(ingredients, "all", limit)
		return { ingredients, pairs, perspectives, bridgeSuggestions: bridges.consensus }
	}

	ingredientProfile(ingredientInput: string) {
		const ingredient = this.resolveIngredient(ingredientInput).name
		const perspectives = Object.fromEntries(
			COOKING_PERSPECTIVES.map((perspective) => [
				perspective,
				{
					neighbors: this.neighbors(ingredient, perspective, 5).results,
					closestModes: this.closestModes(ingredient, perspective, undefined, 3).results,
					cuisines: this.cuisineScores(ingredient, perspective).slice(0, 5),
				},
			]),
		)
		return { ingredient, metadata: this.metadataFor(ingredient), perspectives }
	}

	comparePerspectives(ingredientInput: string, limit: number) {
		const ingredient = this.resolveIngredient(ingredientInput).name
		const perspectives = Object.fromEntries(
			COOKING_PERSPECTIVES.map((perspective) => [
				perspective,
				this.neighbors(ingredient, perspective, limit).results,
			]),
		) as Record<CookingPerspective, RankedIngredient[]>
		const evidence = new Map<string, Partial<Record<CookingPerspective, RankedIngredient>>>()
		for (const perspective of COOKING_PERSPECTIVES) {
			for (const result of perspectives[perspective]) {
				const item = evidence.get(result.ingredient) ?? {}
				item[perspective] = result
				evidence.set(result.ingredient, item)
			}
		}
		const consensus = [...evidence]
			.filter(([, byModel]) => Object.keys(byModel).length > 1)
			.sort((a, b) => Object.keys(b[1]).length - Object.keys(a[1]).length || a[0].localeCompare(b[0]))
			.map(([name, byModel]) => ({ ingredient: name, perspectives: Object.keys(byModel) }))
		const distinctive = Object.fromEntries(
			COOKING_PERSPECTIVES.map((perspective) => [
				perspective,
				perspectives[perspective].filter((item) => Object.keys(evidence.get(item.ingredient)!).length === 1),
			]),
		)
		return { ingredient, perspectives, consensus, distinctive }
	}

	morph(
		seedInput: string,
		perspective: CookingPerspective,
		targetInput: CookingTarget,
		angleDegrees: number,
		limit: number,
	) {
		const seed = this.resolveIngredient(seedInput).name
		const model = this.model(perspective)
		const seedVector = this.row(model, model.index.get(seed)!)
		const target = this.target(model, targetInput)
		const projection = dot(seedVector, target.vector)
		const perpendicular = new Float32Array(this.manifest.dimensions)
		let norm = 0
		for (let i = 0; i < perpendicular.length; i += 1) {
			perpendicular[i] = target.vector[i] - projection * seedVector[i]
			norm += perpendicular[i] * perpendicular[i]
		}
		if (norm < 1e-12)
			return {
				seed,
				perspective,
				target: target.public,
				angleDegrees,
				results: this.neighbors(seed, perspective, limit).results,
			}
		norm = Math.sqrt(norm)
		const theta = (angleDegrees * Math.PI) / 180
		const query = new Float32Array(this.manifest.dimensions)
		for (let i = 0; i < query.length; i += 1) {
			query[i] = Math.cos(theta) * seedVector[i] + Math.sin(theta) * (perpendicular[i] / norm)
		}
		return {
			seed,
			perspective,
			target: target.public,
			angleDegrees,
			results: this.rankVector(model, unit(query), undefined, new Set([seed])).slice(0, limit),
		}
	}

	paretoNavigate(seedInput: string, perspective: CookingPerspective, targetInput: CookingTarget, limit: number) {
		const seed = this.resolveIngredient(seedInput).name
		const model = this.model(perspective)
		const seedVector = this.row(model, model.index.get(seed)!)
		const target = this.target(model, targetInput)
		const candidates = model.names
			.filter((name) => name !== seed)
			.map((ingredient) => {
				const vector = this.row(model, model.index.get(ingredient)!)
				return {
					ingredient,
					seedSimilarity: dot(vector, seedVector),
					targetAlignment: dot(vector, target.vector),
					metadata: this.metadataFor(ingredient),
				}
			})
			.sort((a, b) => b.seedSimilarity - a.seedSimilarity || b.targetAlignment - a.targetAlignment)
		const frontier: typeof candidates = []
		let bestTarget = -Infinity
		for (const candidate of candidates) {
			if (candidate.targetAlignment <= bestTarget) continue
			frontier.push(candidate)
			bestTarget = candidate.targetAlignment
		}
		const sampled = evenlySample(frontier, limit).map((item) => ({
			...item,
			seedSimilarity: round(item.seedSimilarity),
			targetAlignment: round(item.targetAlignment),
		}))
		return { seed, perspective, target: target.public, frontier: sampled }
	}

	listTargets(perspective: CookingPerspective, kind: "direction" | "mode", queryInput: string, limit: number) {
		const model = this.model(perspective)
		const query = normalizeName(queryInput)
		const targets =
			kind === "direction"
				? [...model.directions.keys()].map((id) => ({ id, kind: "direction" as const, label: humanize(id) }))
				: model.modes.map((mode) => ({
						id: mode.mode_id,
						kind: "mode" as const,
						label: mode.label,
						modeKind: mode.kind,
						property: mode.property,
						members: mode.members.slice(0, 8),
					}))
		const filtered = query
			? targets
					.map((target) => ({
						target,
						score: textSearchScore(query, normalizeName(`${target.id} ${target.label}`)),
					}))
					.filter((entry) => entry.score > 0)
					.sort((a, b) => b.score - a.score || a.target.id.localeCompare(b.target.id))
					.map((entry) => entry.target)
			: targets
		return { perspective, kind, total: filtered.length, targets: filtered.slice(0, limit) }
	}

	closestModes(ingredientInput: string, perspective: CookingPerspective, kind: string | undefined, limit: number) {
		const ingredient = this.resolveIngredient(ingredientInput).name
		const model = this.model(perspective)
		const vector = this.row(model, model.index.get(ingredient)!)
		const results = model.modes
			.filter((mode) => !kind || mode.kind === kind)
			.map((mode) => ({
				id: mode.mode_id,
				kind: mode.kind,
				property: mode.property,
				label: mode.label,
				score: round(dot(vector, mode.pole)),
				members: mode.members.slice(0, 8),
			}))
			.sort((a, b) => b.score - a.score)
			.slice(0, limit)
		return { ingredient, perspective, results }
	}

	culturalProfile(ingredientInput: string) {
		const ingredient = this.resolveIngredient(ingredientInput).name
		return {
			ingredient,
			perspectives: Object.fromEntries(
				COOKING_PERSPECTIVES.map((perspective) => [perspective, this.cuisineScores(ingredient, perspective)]),
			),
		}
	}

	compareTargets(perspective: CookingPerspective, aInput: CookingTarget, bInput: CookingTarget) {
		const model = this.model(perspective)
		const a = this.target(model, aInput)
		const b = this.target(model, bInput)
		return { perspective, targetA: a.public, targetB: b.public, cosine: round(dot(a.vector, b.vector)) }
	}

	private cuisineScores(ingredient: string, perspective: CookingPerspective) {
		const model = this.model(perspective)
		const vector = this.row(model, model.index.get(ingredient)!)
		return [...model.directions]
			.filter(([name]) => name.startsWith("cuisine:"))
			.map(([direction, pole]) => {
				const score = dot(vector, pole)
				const allScores = model.names.map((_, index) => dot(this.row(model, index), pole))
				const percentile = (100 * allScores.filter((candidate) => candidate <= score).length) / allScores.length
				return { direction, score: round(score), percentile: round(percentile, 2) }
			})
			.sort((a, b) => b.score - a.score)
	}

	private consensus(rankings: Map<CookingPerspective, RankedIngredient[]>, limit: number) {
		const byName = new Map<string, Partial<Record<CookingPerspective, RankedIngredient>>>()
		for (const [perspective, rows] of rankings) {
			for (const row of rows) {
				const item = byName.get(row.ingredient) ?? {}
				item[perspective] = row
				byName.set(row.ingredient, item)
			}
		}
		return [...byName]
			.map(([ingredient, evidence]) => ({
				ingredient,
				consensusPercentile: round(
					average(COOKING_PERSPECTIVES.map((perspective) => evidence[perspective]?.percentile ?? 0)),
					2,
				),
				metadata: this.metadataFor(ingredient),
				evidence: Object.fromEntries(
					COOKING_PERSPECTIVES.map((perspective) => {
						const row = evidence[perspective]
						return [
							perspective,
							row
								? { score: row.score, rank: row.rank, percentile: row.percentile }
								: { score: null, rank: null, percentile: 0 },
						]
					}),
				),
			}))
			.sort((a, b) => b.consensusPercentile - a.consensusPercentile || a.ingredient.localeCompare(b.ingredient))
			.slice(0, limit)
	}

	private relativeRank(model: LoadedModel, aIndex: number, bIndex: number, score: number) {
		const aScores: number[] = []
		const bScores: number[] = []
		for (let index = 0; index < model.names.length; index += 1) {
			if (index !== aIndex) aScores.push(dotRows(model, aIndex, index))
			if (index !== bIndex) bScores.push(dotRows(model, bIndex, index))
		}
		return {
			rankFromA: 1 + aScores.filter((candidate) => candidate > score).length,
			percentileFromA: round(
				(100 * aScores.filter((candidate) => candidate <= score).length) / aScores.length,
				2,
			),
			rankFromB: 1 + bScores.filter((candidate) => candidate > score).length,
			percentileFromB: round(
				(100 * bScores.filter((candidate) => candidate <= score).length) / bScores.length,
				2,
			),
		}
	}

	private rankVector(
		model: LoadedModel,
		query: Float32Array,
		filters: PairingFilters | undefined,
		excluded: Set<string>,
	): RankedIngredient[] {
		const includeGroups = normalizedSet(filters?.includeGroups)
		const excludeGroups = normalizedSet(filters?.excludeGroups)
		const diet = filters?.diet ?? "any"
		const rows: Omit<RankedIngredient, "rank" | "percentile">[] = []
		for (let index = 0; index < model.names.length; index += 1) {
			const ingredient = model.names[index]
			if (excluded.has(ingredient)) continue
			const metadata = this.metadataFor(ingredient)
			if (diet === "vegetarian" && !metadata.isVegetarian) continue
			if (diet === "vegan" && !metadata.isVegan) continue
			const group = normalizeName(metadata.foodGroup)
			if (includeGroups && !includeGroups.has(group)) continue
			if (excludeGroups?.has(group)) continue
			rows.push({ ingredient, score: dot(query, this.row(model, index)), metadata })
		}
		rows.sort((a, b) => b.score - a.score || a.ingredient.localeCompare(b.ingredient))
		const denominator = Math.max(1, rows.length - 1)
		return rows.map((row, index) => ({
			...row,
			score: round(row.score),
			rank: index + 1,
			percentile: round((100 * (rows.length - index - 1)) / denominator, 2),
		}))
	}

	private target(model: LoadedModel, input: CookingTarget) {
		if (input.kind === "ingredient") {
			const ingredient = this.resolveIngredient(input.name).name
			return {
				vector: this.row(model, model.index.get(ingredient)!),
				public: { kind: "ingredient" as const, id: ingredient, label: humanize(ingredient) },
			}
		}
		if (input.kind === "direction") {
			const exact = model.directions.get(input.name)
			const found = exact
				? ([input.name, exact] as const)
				: [...model.directions].find(([name]) => normalizeName(name) === normalizeName(input.name))
			if (!found) throw new Error(`Unknown ${model.perspective} direction "${input.name}"`)
			return {
				vector: found[1],
				public: { kind: "direction" as const, id: found[0], label: humanize(found[0]) },
			}
		}
		const normalized = normalizeName(input.name)
		const mode = model.modes.find(
			(candidate) => candidate.mode_id === input.name || normalizeName(candidate.label) === normalized,
		)
		if (!mode) throw new Error(`Unknown ${model.perspective} mode "${input.name}"`)
		return {
			vector: mode.pole,
			public: { kind: "mode" as const, id: mode.mode_id, label: mode.label, modeKind: mode.kind },
		}
	}

	private row(model: LoadedModel, index: number): Float32Array {
		return model.embeddings.subarray(index * this.manifest.dimensions, (index + 1) * this.manifest.dimensions)
	}

	private model(perspective: CookingPerspective): LoadedModel {
		const cached = this.models.get(perspective)
		if (cached) return cached
		const source = this.manifest.models[perspective]
		const directory = join(this.root, perspective)
		for (const [file, hash] of Object.entries(source.files)) verifyFile(join(directory, file), hash)
		const config = readJson<EpicureConfig>(join(directory, "config.json"))
		if (config.d_model !== this.manifest.dimensions || config.vocab_size !== this.manifest.vocabularySize) {
			throw new Error(`Epicure ${perspective} dimensions do not match its manifest`)
		}
		const vocab = readJson<Record<string, number>>(join(directory, "vocab.json"))
		const names = namesFromVocab(vocab)
		if (names.length !== this.names.length || names.some((name, index) => name !== this.names[index])) {
			throw new Error(`Epicure ${perspective} vocabulary differs from its siblings`)
		}
		const embeddings = loadSafetensorEmbeddings(
			join(directory, "embeddings.safetensors"),
			config.vocab_size,
			config.d_model,
		)
		normalizeRows(embeddings, config.vocab_size, config.d_model)
		const modes = readJson<RawMode[]>(join(directory, "modes.json")).map((mode) => ({
			...mode,
			pole: unit(mode.pole),
		}))
		const rawDirections = readJson<Record<string, number[]>>(join(directory, "supervised_poles.json"))
		const model: LoadedModel = {
			perspective,
			config,
			names,
			index: new Map(names.map((name, index) => [name, index])),
			embeddings,
			modes,
			directions: new Map(Object.entries(rawDirections).map(([name, vector]) => [name, unit(vector)])),
		}
		this.models.set(perspective, model)
		return model
	}

	private match(input: string, name: string, method: string, confidence: number): IngredientMatch {
		return { input, name, method, confidence, metadata: this.metadataFor(name) }
	}

	private metadataFor(name: string): IngredientMetadata {
		return this.metadata.get(name) ?? EMPTY_METADATA
	}

	private verifyMetadataFiles(): void {
		for (const [file, hash] of Object.entries(this.manifest.metadata.files)) verifyFile(join(this.root, file), hash)
	}
}

export function createEpicureEngine(root?: string): EpicureEngine {
	return new EpicureEngine(root)
}

let sharedEngine: EpicureEngine | null = null

export function getEpicureEngine(): EpicureEngine {
	sharedEngine ??= createEpicureEngine()
	return sharedEngine
}

function readJson<T>(path: string): T {
	return JSON.parse(readFileSync(path, "utf8")) as T
}

function verifyFile(path: string, expected: string): void {
	const actual = createHash("sha256").update(readFileSync(path)).digest("hex")
	if (actual !== expected) throw new Error(`Epicure artifact checksum mismatch: ${path}`)
}

function namesFromVocab(vocab: Record<string, number>): string[] {
	const names = new Array<string>(Object.keys(vocab).length)
	for (const [name, index] of Object.entries(vocab)) names[index] = name
	if (names.some((name) => typeof name !== "string")) throw new Error("Epicure vocabulary indices are incomplete")
	return names
}

function loadSafetensorEmbeddings(path: string, rows: number, dimensions: number): Float32Array {
	const file = readFileSync(path)
	if (file.length < 9) throw new Error(`Invalid safetensors file: ${path}`)
	const headerLength = Number(file.readBigUInt64LE(0))
	const headerEnd = 8 + headerLength
	if (!Number.isSafeInteger(headerLength) || headerEnd > file.length)
		throw new Error(`Invalid safetensors header: ${path}`)
	const header = JSON.parse(file.subarray(8, headerEnd).toString("utf8")) as Record<
		string,
		{ dtype?: string; shape?: number[]; data_offsets?: number[] }
	>
	const tensor = header.embeddings
	if (
		tensor?.dtype !== "F32" ||
		tensor.shape?.[0] !== rows ||
		tensor.shape?.[1] !== dimensions ||
		tensor.data_offsets?.length !== 2
	) {
		throw new Error(`Unexpected Epicure embeddings tensor: ${path}`)
	}
	const [start, end] = tensor.data_offsets
	const count = rows * dimensions
	if (end - start !== count * 4 || headerEnd + end > file.length)
		throw new Error(`Invalid Epicure tensor bounds: ${path}`)
	const out = new Float32Array(count)
	for (let index = 0; index < count; index += 1) out[index] = file.readFloatLE(headerEnd + start + index * 4)
	return out
}

function normalizeRows(values: Float32Array, rows: number, dimensions: number): void {
	for (let row = 0; row < rows; row += 1) {
		const offset = row * dimensions
		let norm = 0
		for (let column = 0; column < dimensions; column += 1) norm += values[offset + column] ** 2
		norm = Math.sqrt(norm)
		if (norm === 0) throw new Error(`Epicure embedding row ${row} has zero length`)
		for (let column = 0; column < dimensions; column += 1) values[offset + column] /= norm
	}
}

function unit(input: ArrayLike<number>): Float32Array {
	const out = Float32Array.from(input)
	let norm = 0
	for (const value of out) norm += value * value
	norm = Math.sqrt(norm)
	if (norm === 0) throw new Error("Cannot normalize a zero-length culinary vector")
	for (let index = 0; index < out.length; index += 1) out[index] /= norm
	return out
}

function dot(a: ArrayLike<number>, b: ArrayLike<number>): number {
	let value = 0
	for (let index = 0; index < a.length; index += 1) value += a[index] * b[index]
	return value
}

function dotRows(model: LoadedModel, a: number, b: number): number {
	const dimensions = model.config.d_model
	let value = 0
	const aOffset = a * dimensions
	const bOffset = b * dimensions
	for (let index = 0; index < dimensions; index += 1) {
		value += model.embeddings[aOffset + index] * model.embeddings[bOffset + index]
	}
	return value
}

function centroid(vectors: Float32Array[]): Float32Array {
	const result = new Float32Array(vectors[0].length)
	for (const vector of vectors) {
		for (let index = 0; index < result.length; index += 1) result[index] += vector[index]
	}
	for (let index = 0; index < result.length; index += 1) result[index] /= vectors.length
	return unit(result)
}

function normalizeName(value: string): string {
	return value
		.normalize("NFKD")
		.replace(/[\u0300-\u036f]/g, "")
		.toLowerCase()
		.replace(/&/g, " and ")
		.replace(/[^a-z0-9]+/g, "_")
		.replace(/^_+|_+$/g, "")
}

function stripModifiers(value: string): string {
	const words = value.split("_")
	const kept = words.filter((word) => !MODIFIERS.has(word))
	return kept.length ? kept.join("_") : value
}

function ingredientSearchScore(query: string, candidate: string): number {
	if (query === candidate) return 1
	if (candidate.split("_").includes(query)) return 0.96 - Math.min(0.1, (candidate.length - query.length) / 100)
	if (candidate.startsWith(query)) return 0.92 - Math.min(0.15, (candidate.length - query.length) / 100)
	if (candidate.endsWith(`_${query}`)) return 0.9 - Math.min(0.15, (candidate.length - query.length) / 100)
	if (candidate.includes(query)) return 0.82 - Math.min(0.15, (candidate.length - query.length) / 100)
	const queryWords = new Set(query.split("_"))
	const candidateWords = new Set(candidate.split("_"))
	const overlap = [...queryWords].filter((word) => candidateWords.has(word)).length
	if (overlap > 0) return 0.7 * (overlap / Math.max(queryWords.size, candidateWords.size))
	const distance = levenshtein(query, candidate)
	const similarity = 1 - distance / Math.max(query.length, candidate.length)
	return similarity >= 0.65 ? similarity * 0.75 : 0
}

function textSearchScore(query: string, candidate: string): number {
	if (query === candidate) return 1
	if (candidate.split("_").includes(query)) return 0.98
	if (candidate.startsWith(query)) return 0.96
	if (candidate.includes(query)) return 0.9
	const words = query.split("_")
	const matches = words.filter((word) => candidate.includes(word)).length
	return matches ? 0.7 * (matches / words.length) : 0
}

function levenshtein(a: string, b: string): number {
	let previous = Array.from({ length: b.length + 1 }, (_, index) => index)
	for (let row = 1; row <= a.length; row += 1) {
		const current = [row]
		for (let column = 1; column <= b.length; column += 1) {
			current[column] = Math.min(
				current[column - 1] + 1,
				previous[column] + 1,
				previous[column - 1] + (a[row - 1] === b[column - 1] ? 0 : 1),
			)
		}
		previous = current
	}
	return previous[b.length]
}

function parseCsv(text: string): string[][] {
	const rows: string[][] = []
	let row: string[] = []
	let field = ""
	let quoted = false
	for (let index = 0; index < text.length; index += 1) {
		const char = text[index]
		if (char === '"') {
			if (quoted && text[index + 1] === '"') {
				field += '"'
				index += 1
			} else quoted = !quoted
		} else if (char === "," && !quoted) {
			row.push(field)
			field = ""
		} else if (char === "\n" && !quoted) {
			row.push(field.replace(/\r$/, ""))
			rows.push(row)
			row = []
			field = ""
		} else field += char
	}
	if (field || row.length) {
		row.push(field)
		rows.push(row)
	}
	return rows
}

function loadMetadata(path: string): Map<string, IngredientMetadata> {
	const [header, ...rows] = parseCsv(readFileSync(path, "utf8"))
	const columns = new Map(header.map((name, index) => [name, index]))
	const value = (row: string[], name: string) => row[columns.get(name)!] ?? ""
	return new Map(
		rows
			.filter((row) => value(row, "name"))
			.map((row) => {
				const name = value(row, "name")
				const nova = Number(value(row, "nova_level"))
				const sourceVegetarian = value(row, "is_vegetarian") === "True"
				const sourceVegan = value(row, "is_vegan") === "True"
				const animalDerived = !ANIMAL_NAME_EXCEPTIONS.has(name) && hasAnyWord(name, ANIMAL_INGREDIENT_WORDS)
				const dairyOrEggDerived =
					NON_VEGAN_EXACT_NAMES.has(name) ||
					(!VEGAN_DAIRY_NAME_EXCEPTIONS.has(name) && hasAnyWord(name, NON_VEGAN_WORDS))
				return [
					name,
					{
						foodGroup: value(row, "food_group") || "Unknown",
						primaryCategory: value(row, "primary_category") || "Unknown",
						isVegetarian: sourceVegetarian && !animalDerived,
						isVegan: sourceVegan && !animalDerived && !dairyOrEggDerived,
						cuisineRegion: value(row, "cuisine_region") || null,
						novaLevel: Number.isFinite(nova) && value(row, "nova_level") ? nova : null,
					},
				]
			}),
	)
}

function hasAnyWord(name: string, words: Set<string>): boolean {
	return name.split("_").some((word) => words.has(word))
}

function loadAliases(path: string, names: string[]): Map<string, string> {
	const aliases = new Map(names.map((name) => [normalizeName(name), name]))
	const [header, ...rows] = parseCsv(readFileSync(path, "utf8"))
	const finalIndex = header.indexOf("final_name")
	const variantsIndex = header.indexOf("original_names_consolidated")
	for (const row of rows) {
		const canonical = row[finalIndex]
		if (!canonical || !names.includes(canonical)) continue
		for (const match of row[variantsIndex]?.matchAll(/['"]([^'"]+)['"]/g) ?? []) {
			const alias = normalizeName(match[1])
			if (alias && !aliases.has(alias)) aliases.set(alias, canonical)
		}
	}
	return aliases
}

function normalizedSet(values: string[] | undefined): Set<string> | undefined {
	if (!values?.length) return undefined
	return new Set(values.map(normalizeName))
}

function unique<T>(values: T[]): T[] {
	return [...new Set(values)]
}

function average(values: number[]): number {
	return values.reduce((sum, value) => sum + value, 0) / values.length
}

function round(value: number, digits = ROUND_DIGITS): number {
	return Number(value.toFixed(digits))
}

function humanize(value: string): string {
	return value.replace(/[_/:]+/g, " ").replace(/\b\w/g, (character) => character.toUpperCase())
}

function evenlySample<T>(values: T[], limit: number): T[] {
	if (values.length <= limit) return values
	if (limit === 1) return [values[0]]
	return Array.from({ length: limit }, (_, index) => values[Math.round((index * (values.length - 1)) / (limit - 1))])
}
