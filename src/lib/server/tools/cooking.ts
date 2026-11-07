import { executeAgendaTool } from "../core/agenda-tools"
import { builtinToolDefinition } from "./native-registry.ts"
import type { BuiltinTool } from "./types"

export const cookingTools: BuiltinTool[] = [
	{
		name: "cooking_ingredient_search",
		get definition() {
			return builtinToolDefinition("cooking_ingredient_search")
		},
		execute: (args, ctx) => executeAgendaTool("cooking_ingredient_search", args, {}, ctx),
	},
	{
		name: "cooking_ingredient_profile",
		get definition() {
			return builtinToolDefinition("cooking_ingredient_profile")
		},
		execute: (args, ctx) => executeAgendaTool("cooking_ingredient_profile", args, {}, ctx),
	},
	{
		name: "cooking_neighbors",
		get definition() {
			return builtinToolDefinition("cooking_neighbors")
		},
		execute: (args, ctx) => executeAgendaTool("cooking_neighbors", args, {}, ctx),
	},
	{
		name: "cooking_find_pairings",
		get definition() {
			return builtinToolDefinition("cooking_find_pairings")
		},
		execute: (args, ctx) => executeAgendaTool("cooking_find_pairings", args, {}, ctx),
	},
	{
		name: "cooking_pairing_score",
		get definition() {
			return builtinToolDefinition("cooking_pairing_score")
		},
		execute: (args, ctx) => executeAgendaTool("cooking_pairing_score", args, {}, ctx),
	},
	{
		name: "cooking_dish_analysis",
		get definition() {
			return builtinToolDefinition("cooking_dish_analysis")
		},
		execute: (args, ctx) => executeAgendaTool("cooking_dish_analysis", args, {}, ctx),
	},
	{
		name: "cooking_compare_perspectives",
		get definition() {
			return builtinToolDefinition("cooking_compare_perspectives")
		},
		execute: (args, ctx) => executeAgendaTool("cooking_compare_perspectives", args, {}, ctx),
	},
	{
		name: "cooking_morph",
		get definition() {
			return builtinToolDefinition("cooking_morph")
		},
		execute: (args, ctx) => executeAgendaTool("cooking_morph", args, {}, ctx),
	},
	{
		name: "cooking_pareto_navigate",
		get definition() {
			return builtinToolDefinition("cooking_pareto_navigate")
		},
		execute: (args, ctx) => executeAgendaTool("cooking_pareto_navigate", args, {}, ctx),
	},
	{
		name: "cooking_list_targets",
		get definition() {
			return builtinToolDefinition("cooking_list_targets")
		},
		execute: (args, ctx) => executeAgendaTool("cooking_list_targets", args, {}, ctx),
	},
	{
		name: "cooking_closest_modes",
		get definition() {
			return builtinToolDefinition("cooking_closest_modes")
		},
		execute: (args, ctx) => executeAgendaTool("cooking_closest_modes", args, {}, ctx),
	},
	{
		name: "cooking_cultural_profile",
		get definition() {
			return builtinToolDefinition("cooking_cultural_profile")
		},
		execute: (args, ctx) => executeAgendaTool("cooking_cultural_profile", args, {}, ctx),
	},
	{
		name: "cooking_compare_targets",
		get definition() {
			return builtinToolDefinition("cooking_compare_targets")
		},
		execute: (args, ctx) => executeAgendaTool("cooking_compare_targets", args, {}, ctx),
	},
]
