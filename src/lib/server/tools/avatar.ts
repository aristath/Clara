import { listAvatarExpressions, setAvatarExpression } from "../avatar/client"
import { llmString } from "../llm/strings"
import { requiredStringArg, type BuiltinTool } from "./types"
import type { AvatarValue } from "$lib/types/avatar"

export const avatarTools: BuiltinTool[] = [
	{
		name: "avatar_list_expressions",
		definition: {
			type: "function",
			function: {
				name: "avatar_list_expressions",
				description: "",
				parameters: {
					type: "object",
					properties: {},
				},
			},
		},
		execute: async () => {
			const descriptions = await listAvatarExpressions()
			const names = Object.keys(descriptions).sort()
			const lines = names.map((name) => {
				const note = descriptions[name]?.trim()
				return note ? `- ${name}: ${note}` : `- ${name}`
			})

			return {
				ok: true,
				text: llmString("tool_results.avatar.expressions", {
					count: names.length,
					expressions: lines.join("\n"),
				}),
				data: {
					count: names.length,
					expressions: descriptions,
				},
			}
		},
	},
	{
		name: "avatar_set_expression",
		definition: {
			type: "function",
			function: {
				name: "avatar_set_expression",
				description: "",
				parameters: {
					type: "object",
					properties: {
						expression: { type: "string", description: "" },
						value: {
							description: "",
							anyOf: [
								{ type: "number" },
								{
									type: "array",
									items: { type: "number" },
									minItems: 2,
									maxItems: 2,
								},
							],
						},
					},
					required: ["expression", "value"],
				},
			},
		},
		execute: async ({ expression, value }) => {
			const normalizedExpression = requiredStringArg(expression, "expression").trim()
			const normalizedValue = expressionValueArg(value, "value")
			const payload = await setAvatarExpression(normalizedExpression, normalizedValue)

			return {
				ok: true,
				text: llmString("tool_results.avatar.set_expression", {
					expression: payload.expression,
					value: JSON.stringify(payload.value),
					revision: payload.revision ?? "unknown",
				}),
				data: {
					expression: payload.expression,
					value: payload.value,
					revision: payload.revision,
				},
			}
		},
	},
]

function expressionValueArg(value: unknown, field: string): AvatarValue {
	if (typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1) {
		return value
	}
	if (
		Array.isArray(value) &&
		value.length === 2 &&
		value.every((item) => typeof item === "number" && Number.isFinite(item) && item >= 0 && item <= 1)
	) {
		return value[0] <= value[1] ? [value[0], value[1]] : [value[1], value[0]]
	}
	throw new Error(llmString("tool_errors.avatar.value", { field }))
}
