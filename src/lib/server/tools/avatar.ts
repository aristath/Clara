import { llmString } from "../llm/strings"
import { requiredStringArg, type BuiltinTool } from "./types"

const DEFAULT_AVATAR_BASE_URL = "http://127.0.0.1:2747"
const DEFAULT_TIMEOUT_MS = 3000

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
			const expressions = await getAvatarJson("/expressions")
			const descriptions = expressionDescriptionsFrom(expressions)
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
			const result = await postAvatarJson("/expression", {
				expression: normalizedExpression,
				value: normalizedValue,
			})
			const payload = avatarSetResultFrom(result)

			return {
				ok: true,
				text: llmString("tool_results.avatar.set_expression", {
					expression: payload.expression,
					value: JSON.stringify(payload.value),
					revision: payload.revision,
				}),
				data: payload,
			}
		},
	},
]

function avatarBaseUrl(): string {
	const raw = (process.env.CLARA_AVATAR_BASE_URL ?? DEFAULT_AVATAR_BASE_URL).trim()
	let url: URL
	try {
		url = new URL(raw)
	} catch {
		throw new Error(llmString("tool_errors.avatar.base_url", { url: raw }))
	}
	if (url.protocol !== "http:" && url.protocol !== "https:") {
		throw new Error(llmString("tool_errors.avatar.base_url", { url: raw }))
	}
	return url.toString().replace(/\/$/, "")
}

function avatarTimeoutMs(): number {
	const raw = Number(process.env.CLARA_AVATAR_TIMEOUT_MS)
	return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : DEFAULT_TIMEOUT_MS
}

async function getAvatarJson(path: string): Promise<unknown> {
	return requestAvatarJson(path, { method: "GET" })
}

async function postAvatarJson(path: string, body: Record<string, unknown>): Promise<unknown> {
	return requestAvatarJson(path, {
		method: "POST",
		body: JSON.stringify(body),
	})
}

async function requestAvatarJson(path: string, init: RequestInit): Promise<unknown> {
	const timeoutMs = avatarTimeoutMs()
	const controller = new AbortController()
	const timeout = setTimeout(() => controller.abort(), timeoutMs)
	const headers = new Headers(init.headers)
	headers.set("accept", "application/json")
	if (init.body !== undefined) headers.set("content-type", "application/json")
	const token = process.env.CLARA_AVATAR_TOKEN?.trim()
	if (token) headers.set("authorization", `Bearer ${token}`)

	try {
		const response = await fetch(`${avatarBaseUrl()}${path}`, {
			...init,
			headers,
			signal: controller.signal,
		})
		const text = await response.text()
		const parsed = text.trim() ? parseJson(text, path) : null
		if (!response.ok) {
			throw new Error(llmString("tool_errors.avatar.http", {
				status: response.status,
				detail: avatarErrorDetail(parsed, text),
			}))
		}
		return parsed
	} catch (err) {
		if (isAbortError(err)) {
			throw new Error(llmString("tool_errors.avatar.timeout", { timeout_ms: timeoutMs }))
		}
		throw err
	} finally {
		clearTimeout(timeout)
	}
}

function parseJson(text: string, path: string): unknown {
	try {
		return JSON.parse(text)
	} catch {
		throw new Error(llmString("tool_errors.avatar.invalid_json", { path }))
	}
}

function expressionDescriptionsFrom(value: unknown): Record<string, string> {
	if (!isRecord(value)) throw new Error(llmString("tool_errors.avatar.expressions_shape"))
	const result: Record<string, string> = {}
	for (const [name, description] of Object.entries(value)) {
		if (typeof description !== "string") {
			throw new Error(llmString("tool_errors.avatar.expressions_shape"))
		}
		result[name] = description
	}
	return result
}

function expressionValueArg(value: unknown, field: string): number | [number, number] {
	if (typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1) {
		return value
	}
	if (
		Array.isArray(value)
		&& value.length === 2
		&& value.every((item) => typeof item === "number" && Number.isFinite(item) && item >= 0 && item <= 1)
	) {
		return value[0] <= value[1] ? [value[0], value[1]] : [value[1], value[0]]
	}
	throw new Error(llmString("tool_errors.avatar.value", { field }))
}

function avatarSetResultFrom(value: unknown): { expression: string; value: unknown; revision: number } {
	if (!isRecord(value)) throw new Error(llmString("tool_errors.avatar.set_shape"))
	const { expression, revision } = value
	if (typeof expression !== "string") throw new Error(llmString("tool_errors.avatar.set_shape"))
	if (typeof revision !== "number" || !Number.isInteger(revision)) {
		throw new Error(llmString("tool_errors.avatar.set_shape"))
	}
	return {
		expression,
		value: value.value,
		revision,
	}
}

function avatarErrorDetail(parsed: unknown, fallback: string): string {
	if (isRecord(parsed) && typeof parsed.error === "string" && parsed.error.trim()) {
		return parsed.error.trim()
	}
	return fallback.trim() || "request failed"
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value)
}

function isAbortError(err: unknown): boolean {
	return err instanceof DOMException && err.name === "AbortError"
}
