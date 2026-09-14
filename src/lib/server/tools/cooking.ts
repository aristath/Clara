import {
	getEpicureEngine,
	type CookingDiet,
	type CookingPerspective,
	type CookingPerspectiveInput,
	type CookingTarget,
} from "../cooking/epicure"
import { llmString } from "../llm/strings"
import { requiredStringArg, type BuiltinTool, type ToolResult } from "./types"

const PERSPECTIVE_ALIASES: Record<string, CookingPerspective> = {
	recipe_context: "recipe_context",
	cooc: "recipe_context",
	practical: "recipe_context",
	balanced: "balanced",
	core: "balanced",
	chemistry: "chemistry",
	chem: "chemistry",
}
const MODE_KINDS = new Set(["binary", "continuous", "factor"])

const perspectiveProperty = {
	type: "string",
	enum: Object.keys(PERSPECTIVE_ALIASES),
	description: "",
} as const

const allPerspectiveProperty = {
	type: "string",
	enum: [...Object.keys(PERSPECTIVE_ALIASES), "all"],
	description: "",
} as const

const ingredientProperty = { type: "string", description: "" } as const
const ingredientsProperty = {
	type: "array",
	items: { type: "string" },
	minItems: 1,
	maxItems: 30,
	description: "",
} as const
const limitProperty = { type: "integer", minimum: 1, maximum: 50, description: "" } as const
const targetProperty = {
	type: "object",
	properties: {
		kind: { type: "string", enum: ["ingredient", "direction", "mode"] },
		name: { type: "string" },
	},
	required: ["kind", "name"],
	additionalProperties: false,
	description: "",
} as const

function result(data: Record<string, unknown>): ToolResult {
	return { ok: true, text: llmString("tool_results.cooking.completed"), data }
}

function perspective(value: unknown, field: string, fallback: CookingPerspective): CookingPerspective {
	if (value === undefined || value === null || value === "") return fallback
	const raw = requiredStringArg(value, field).trim().toLowerCase()
	const resolved = PERSPECTIVE_ALIASES[raw]
	if (!resolved) throw new Error(`${field} must be recipe_context, balanced, or chemistry`)
	return resolved
}

function perspectiveOrAll(value: unknown): CookingPerspectiveInput {
	if (value === undefined || value === null || value === "") return "all"
	const raw = requiredStringArg(value, "perspective").trim().toLowerCase()
	if (raw === "all") return "all"
	return perspective(raw, "perspective", "balanced")
}

function integer(value: unknown, field: string, fallback: number, minimum: number, maximum: number): number {
	if (value === undefined || value === null || value === "") return fallback
	if (!Number.isSafeInteger(value) || (value as number) < minimum || (value as number) > maximum) {
		throw new Error(`${field} must be an integer from ${minimum} through ${maximum}`)
	}
	return value as number
}

function numberInRange(value: unknown, field: string, fallback: number, minimum: number, maximum: number): number {
	if (value === undefined || value === null || value === "") return fallback
	if (typeof value !== "number" || !Number.isFinite(value) || value < minimum || value > maximum) {
		throw new Error(`${field} must be a number from ${minimum} through ${maximum}`)
	}
	return value
}

function strings(value: unknown, field: string, required = false): string[] {
	if (value === undefined || value === null) {
		if (required) throw new Error(`${field} is required`)
		return []
	}
	if (!Array.isArray(value) || (required && value.length === 0) || value.length > 30) {
		throw new Error(`${field} must be a ${required ? "non-empty " : ""}array of at most 30 strings`)
	}
	return value.map((item, index) => requiredStringArg(item, `${field}[${index}]`).trim())
}

function diet(value: unknown): CookingDiet {
	if (value === undefined || value === null || value === "") return "any"
	const selected = requiredStringArg(value, "diet").trim().toLowerCase()
	if (selected !== "any" && selected !== "vegetarian" && selected !== "vegan") {
		throw new Error("diet must be any, vegetarian, or vegan")
	}
	return selected
}

function target(value: unknown, field: string): CookingTarget {
	if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${field} must be an object`)
	const record = value as Record<string, unknown>
	const kind = requiredStringArg(record.kind, `${field}.kind`).trim()
	if (kind !== "ingredient" && kind !== "direction" && kind !== "mode") {
		throw new Error(`${field}.kind must be ingredient, direction, or mode`)
	}
	return { kind, name: requiredStringArg(record.name, `${field}.name`).trim() }
}

function optionalModeKind(value: unknown): string | undefined {
	if (value === undefined || value === null || value === "") return undefined
	const kind = requiredStringArg(value, "kind").trim().toLowerCase()
	if (!MODE_KINDS.has(kind)) throw new Error("kind must be binary, continuous, or factor")
	return kind
}

export const cookingTools: BuiltinTool[] = [
	{
		name: "cooking_ingredient_search",
		definition: {
			type: "function",
			function: {
				name: "cooking_ingredient_search",
				description: "",
				parameters: {
					type: "object",
					properties: { query: { type: "string", description: "" }, limit: limitProperty },
					required: ["query"],
					additionalProperties: false,
				},
			},
		},
		execute: (args) => {
			const engine = getEpicureEngine()
			return result({
				results: engine.searchIngredients(
					requiredStringArg(args.query, "query").trim(),
					integer(args.limit, "limit", 10, 1, 50),
				),
				model: { local: true, ...engine.info() },
			})
		},
	},
	{
		name: "cooking_ingredient_profile",
		definition: {
			type: "function",
			function: {
				name: "cooking_ingredient_profile",
				description: "",
				parameters: {
					type: "object",
					properties: { ingredient: ingredientProperty },
					required: ["ingredient"],
					additionalProperties: false,
				},
			},
		},
		execute: (args) =>
			result(getEpicureEngine().ingredientProfile(requiredStringArg(args.ingredient, "ingredient"))),
	},
	{
		name: "cooking_neighbors",
		definition: {
			type: "function",
			function: {
				name: "cooking_neighbors",
				description: "",
				parameters: {
					type: "object",
					properties: {
						ingredient: ingredientProperty,
						perspective: perspectiveProperty,
						limit: limitProperty,
					},
					required: ["ingredient"],
					additionalProperties: false,
				},
			},
		},
		execute: (args) =>
			result(
				getEpicureEngine().neighbors(
					requiredStringArg(args.ingredient, "ingredient"),
					perspective(args.perspective, "perspective", "balanced"),
					integer(args.limit, "limit", 10, 1, 50),
				),
			),
	},
	{
		name: "cooking_find_pairings",
		definition: {
			type: "function",
			function: {
				name: "cooking_find_pairings",
				description: "",
				parameters: {
					type: "object",
					properties: {
						ingredients: ingredientsProperty,
						perspective: allPerspectiveProperty,
						diet: { type: "string", enum: ["any", "vegetarian", "vegan"], description: "" },
						include_groups: ingredientsProperty,
						exclude_groups: ingredientsProperty,
						exclude_ingredients: ingredientsProperty,
						limit: limitProperty,
					},
					required: ["ingredients"],
					additionalProperties: false,
				},
			},
		},
		execute: (args) =>
			result(
				getEpicureEngine().findPairings(
					strings(args.ingredients, "ingredients", true),
					perspectiveOrAll(args.perspective),
					integer(args.limit, "limit", 12, 1, 50),
					{
						diet: diet(args.diet),
						includeGroups: strings(args.include_groups, "include_groups"),
						excludeGroups: strings(args.exclude_groups, "exclude_groups"),
						excludeIngredients: strings(args.exclude_ingredients, "exclude_ingredients"),
					},
				),
			),
	},
	{
		name: "cooking_pairing_score",
		definition: {
			type: "function",
			function: {
				name: "cooking_pairing_score",
				description: "",
				parameters: {
					type: "object",
					properties: { ingredient_a: ingredientProperty, ingredient_b: ingredientProperty },
					required: ["ingredient_a", "ingredient_b"],
					additionalProperties: false,
				},
			},
		},
		execute: (args) =>
			result(
				getEpicureEngine().pairingScore(
					requiredStringArg(args.ingredient_a, "ingredient_a"),
					requiredStringArg(args.ingredient_b, "ingredient_b"),
				),
			),
	},
	{
		name: "cooking_dish_analysis",
		definition: {
			type: "function",
			function: {
				name: "cooking_dish_analysis",
				description: "",
				parameters: {
					type: "object",
					properties: { ingredients: { ...ingredientsProperty, minItems: 2 }, limit: limitProperty },
					required: ["ingredients"],
					additionalProperties: false,
				},
			},
		},
		execute: (args) =>
			result(
				getEpicureEngine().analyzeDish(
					strings(args.ingredients, "ingredients", true),
					integer(args.limit, "limit", 10, 1, 50),
				),
			),
	},
	{
		name: "cooking_compare_perspectives",
		definition: {
			type: "function",
			function: {
				name: "cooking_compare_perspectives",
				description: "",
				parameters: {
					type: "object",
					properties: { ingredient: ingredientProperty, limit: limitProperty },
					required: ["ingredient"],
					additionalProperties: false,
				},
			},
		},
		execute: (args) =>
			result(
				getEpicureEngine().comparePerspectives(
					requiredStringArg(args.ingredient, "ingredient"),
					integer(args.limit, "limit", 10, 1, 50),
				),
			),
	},
	{
		name: "cooking_morph",
		definition: {
			type: "function",
			function: {
				name: "cooking_morph",
				description: "",
				parameters: {
					type: "object",
					properties: {
						seed: ingredientProperty,
						perspective: perspectiveProperty,
						target: targetProperty,
						angle_degrees: { type: "number", minimum: 0, maximum: 90, description: "" },
						limit: limitProperty,
					},
					required: ["seed", "target"],
					additionalProperties: false,
				},
			},
		},
		execute: (args) =>
			result(
				getEpicureEngine().morph(
					requiredStringArg(args.seed, "seed"),
					perspective(args.perspective, "perspective", "balanced"),
					target(args.target, "target"),
					numberInRange(args.angle_degrees, "angle_degrees", 25, 0, 90),
					integer(args.limit, "limit", 10, 1, 50),
				),
			),
	},
	{
		name: "cooking_pareto_navigate",
		definition: {
			type: "function",
			function: {
				name: "cooking_pareto_navigate",
				description: "",
				parameters: {
					type: "object",
					properties: {
						seed: ingredientProperty,
						perspective: perspectiveProperty,
						target: targetProperty,
						limit: limitProperty,
					},
					required: ["seed", "target"],
					additionalProperties: false,
				},
			},
		},
		execute: (args) =>
			result(
				getEpicureEngine().paretoNavigate(
					requiredStringArg(args.seed, "seed"),
					perspective(args.perspective, "perspective", "balanced"),
					target(args.target, "target"),
					integer(args.limit, "limit", 12, 1, 50),
				),
			),
	},
	{
		name: "cooking_list_targets",
		definition: {
			type: "function",
			function: {
				name: "cooking_list_targets",
				description: "",
				parameters: {
					type: "object",
					properties: {
						perspective: perspectiveProperty,
						kind: { type: "string", enum: ["direction", "mode"], description: "" },
						query: { type: "string", description: "" },
						limit: limitProperty,
					},
					required: ["kind"],
					additionalProperties: false,
				},
			},
		},
		execute: (args) => {
			const kind = requiredStringArg(args.kind, "kind").trim()
			if (kind !== "direction" && kind !== "mode") throw new Error("kind must be direction or mode")
			const query = args.query === undefined ? "" : requiredStringArg(args.query, "query")
			return result(
				getEpicureEngine().listTargets(
					perspective(args.perspective, "perspective", "balanced"),
					kind,
					query,
					integer(args.limit, "limit", 20, 1, 50),
				),
			)
		},
	},
	{
		name: "cooking_closest_modes",
		definition: {
			type: "function",
			function: {
				name: "cooking_closest_modes",
				description: "",
				parameters: {
					type: "object",
					properties: {
						ingredient: ingredientProperty,
						perspective: perspectiveProperty,
						kind: { type: "string", enum: [...MODE_KINDS], description: "" },
						limit: limitProperty,
					},
					required: ["ingredient"],
					additionalProperties: false,
				},
			},
		},
		execute: (args) =>
			result(
				getEpicureEngine().closestModes(
					requiredStringArg(args.ingredient, "ingredient"),
					perspective(args.perspective, "perspective", "balanced"),
					optionalModeKind(args.kind),
					integer(args.limit, "limit", 5, 1, 50),
				),
			),
	},
	{
		name: "cooking_cultural_profile",
		definition: {
			type: "function",
			function: {
				name: "cooking_cultural_profile",
				description: "",
				parameters: {
					type: "object",
					properties: { ingredient: ingredientProperty },
					required: ["ingredient"],
					additionalProperties: false,
				},
			},
		},
		execute: (args) => result(getEpicureEngine().culturalProfile(requiredStringArg(args.ingredient, "ingredient"))),
	},
	{
		name: "cooking_compare_targets",
		definition: {
			type: "function",
			function: {
				name: "cooking_compare_targets",
				description: "",
				parameters: {
					type: "object",
					properties: {
						perspective: perspectiveProperty,
						target_a: targetProperty,
						target_b: targetProperty,
					},
					required: ["target_a", "target_b"],
					additionalProperties: false,
				},
			},
		},
		execute: (args) =>
			result(
				getEpicureEngine().compareTargets(
					perspective(args.perspective, "perspective", "balanced"),
					target(args.target_a, "target_a"),
					target(args.target_b, "target_b"),
				),
			),
	},
]
