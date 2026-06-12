import { llmString } from "../llm/strings"
import { emitActivity } from "../observability/activity"
import type { AvatarStatus, AvatarValue } from "$lib/types/avatar"

const DEFAULT_AVATAR_BASE_URL = "http://127.0.0.1:2747"
const DEFAULT_TIMEOUT_MS = 3000

export function avatarBaseUrl(): string {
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

export async function listAvatarExpressions(): Promise<Record<string, string>> {
	return expressionDescriptionsFrom(await getAvatarJson("/expressions"))
}

export async function getAvatarStatus(): Promise<AvatarStatus> {
	const status = await getAvatarJson("/status")
	if (!isRecord(status)) throw new Error(llmString("tool_errors.avatar.status_shape"))
	if (typeof status.expression !== "string") throw new Error(llmString("tool_errors.avatar.status_shape"))
	const value = avatarValueFrom(status.value)
	const revision =
		typeof status.revision === "number" && Number.isInteger(status.revision) ? status.revision : undefined
	return { expression: status.expression, value, revision }
}

export async function setAvatarExpression(expression: string, value: AvatarValue): Promise<AvatarStatus> {
	const result = await postAvatarJson("/expression", { expression, value })
	const status = avatarSetResultFrom(result)
	emitActivity({
		type: "avatar.expression.changed",
		expression: status.expression,
		value: status.value,
		revision: status.revision,
	})
	return status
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
			throw new Error(
				llmString("tool_errors.avatar.http", {
					status: response.status,
					detail: avatarErrorDetail(parsed, text),
				}),
			)
		}
		return parsed
	} catch (err) {
		if (isAbortError(err)) {
			throw new Error(llmString("tool_errors.avatar.timeout", { timeout_ms: timeoutMs }), { cause: err })
		}
		throw err
	} finally {
		clearTimeout(timeout)
	}
}

function avatarTimeoutMs(): number {
	const raw = Number(process.env.CLARA_AVATAR_TIMEOUT_MS)
	return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : DEFAULT_TIMEOUT_MS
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

function avatarSetResultFrom(value: unknown): AvatarStatus {
	if (!isRecord(value)) throw new Error(llmString("tool_errors.avatar.set_shape"))
	const { expression, revision } = value
	if (typeof expression !== "string") throw new Error(llmString("tool_errors.avatar.set_shape"))
	if (typeof revision !== "number" || !Number.isInteger(revision)) {
		throw new Error(llmString("tool_errors.avatar.set_shape"))
	}
	return {
		expression,
		value: avatarValueFrom(value.value),
		revision,
	}
}

function avatarValueFrom(value: unknown): AvatarValue {
	if (typeof value === "number" && Number.isFinite(value)) return value
	if (
		Array.isArray(value) &&
		value.length === 2 &&
		value.every((item) => typeof item === "number" && Number.isFinite(item))
	) {
		return [value[0], value[1]]
	}
	throw new Error(llmString("tool_errors.avatar.value", { field: "value" }))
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
