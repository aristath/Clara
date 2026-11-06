import { executeAgendaTool } from "../core/agenda-tools"
import type { BuiltinTool } from "./types"

const PERSPECTIVES = ["recipe_context", "cooc", "practical", "balanced", "core", "chemistry", "chem"] as const

const MODE_KINDS = new Set(["binary", "continuous", "factor"])

const perspectiveProperty = {
	type: "string",
	enum: PERSPECTIVES,
	description: "",
} as const

const allPerspectiveProperty = {
	type: "string",
	enum: [...PERSPECTIVES, "all"],
	description: "",
} as const

const ingredientProperty = { type: "string", description: "" } as const
const ingredientsProperty = {
	type: "array",
	items: { type: "string" },
	minItems: 1,
	description: "",
} as const
const limitProperty = { type: "integer", minimum: 1, description: "" } as const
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
		execute: (args, ctx) => executeAgendaTool("cooking_ingredient_search", args, {}, ctx),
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
		execute: (args, ctx) => executeAgendaTool("cooking_ingredient_profile", args, {}, ctx),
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
		execute: (args, ctx) => executeAgendaTool("cooking_neighbors", args, {}, ctx),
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
						candidates: ingredientsProperty,
						candidate_query: { type: "string", description: "" },
						limit: limitProperty,
					},
					required: ["ingredients"],
					additionalProperties: false,
				},
			},
		},
		execute: (args, ctx) => executeAgendaTool("cooking_find_pairings", args, {}, ctx),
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
		execute: (args, ctx) => executeAgendaTool("cooking_pairing_score", args, {}, ctx),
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
					properties: {
						ingredients: { ...ingredientsProperty, minItems: 2 },
						limit: limitProperty,
						pair_offset: { type: "integer", minimum: 0, description: "" },
						pair_limit: { type: "integer", minimum: 1, description: "" },
					},
					required: ["ingredients"],
					additionalProperties: false,
				},
			},
		},
		execute: (args, ctx) => executeAgendaTool("cooking_dish_analysis", args, {}, ctx),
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
		execute: (args, ctx) => executeAgendaTool("cooking_compare_perspectives", args, {}, ctx),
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
						angle_degrees: { type: "number", description: "" },
						limit: limitProperty,
					},
					required: ["seed", "target"],
					additionalProperties: false,
				},
			},
		},
		execute: (args, ctx) => executeAgendaTool("cooking_morph", args, {}, ctx),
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
		execute: (args, ctx) => executeAgendaTool("cooking_pareto_navigate", args, {}, ctx),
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
		execute: (args, ctx) => executeAgendaTool("cooking_list_targets", args, {}, ctx),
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
		execute: (args, ctx) => executeAgendaTool("cooking_closest_modes", args, {}, ctx),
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
		execute: (args, ctx) => executeAgendaTool("cooking_cultural_profile", args, {}, ctx),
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
		execute: (args, ctx) => executeAgendaTool("cooking_compare_targets", args, {}, ctx),
	},
]
