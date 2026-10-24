import { isDeepStrictEqual } from "node:util"
import type OpenAI from "openai"
import { object, targetInvocation, type ShortcodeRecipe } from "./recipes"
import { getPlaybookByName } from "../playbooks/definitions"
import { splitExecutionArguments } from "../tools/execution-policy"

export type CapabilityDefinitions = OpenAI.Chat.ChatCompletionTool[]
export function validateRecipeTarget(recipe: ShortcodeRecipe, definitions: CapabilityDefinitions): void {
	const name = recipe.playbook ? "run_playbook" : recipe.tool_call
	const definition = definitions.find((d) => d.type === "function" && d.function.name === name)
	if (definition?.type !== "function") throw new Error(`Target ${name} is unknown or unavailable in this context`)
	if (recipe.playbook && !getPlaybookByName(recipe.playbook))
		throw new Error(`Playbook ${recipe.playbook} does not exist`)
	const props = Object.fromEntries(Object.entries(recipe.props).map(([key, p]) => [key, p.default]))
	const { args } = targetInvocation(recipe, props, "example content")
	validateArgs(
		splitExecutionArguments(args).args,
		definition.function.parameters,
		recipe.playbook ? {} : recipe.tool_call_args,
	)
}
function validateArgs(value: unknown, rawSchema: unknown, mapping: unknown, path = "arguments"): void {
	if (!object(rawSchema)) return
	if (rawSchema.anyOf || rawSchema.oneOf || rawSchema.$ref) return // Handler remains authoritative for complex schemas.
	const schema = rawSchema
	const dynamic = mapping === "$content"
	const type = schema.type
	const types = Array.isArray(type) ? type : typeof type === "string" ? [type] : []
	if (
		types.length &&
		!types.some((t) =>
			t === "null"
				? value === null
				: t === "object"
					? object(value)
					: t === "array"
						? Array.isArray(value)
						: t === "integer"
							? Number.isInteger(value)
							: typeof value === t,
		)
	)
		throw new Error(`${path} has an incompatible type for its target`)
	if (!dynamic && Array.isArray(schema.enum) && !schema.enum.some((option) => isDeepStrictEqual(option, value)))
		throw new Error(`${path} is not an allowed target value`)
	if (object(value)) {
		const properties = object(schema.properties) ? schema.properties : {}
		for (const key of Array.isArray(schema.required) ? (schema.required as string[]) : [])
			if (!Object.hasOwn(value, key)) throw new Error(`${path}.${key} is required by the target`)
		for (const [key, item] of Object.entries(value)) {
			if (schema.additionalProperties === false && !Object.hasOwn(properties, key))
				throw new Error(`${path}.${key} is not accepted by the target`)
			validateArgs(
				item,
				properties[key] ?? schema.additionalProperties,
				object(mapping) ? mapping[key] : undefined,
				`${path}.${key}`,
			)
		}
	}
	if (Array.isArray(value))
		value.forEach((item, index) =>
			validateArgs(item, schema.items, Array.isArray(mapping) ? mapping[index] : undefined, `${path}[${index}]`),
		)
}
