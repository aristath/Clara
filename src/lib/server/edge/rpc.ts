import { POST as voiceFocus } from "../../../server/routes/api/audio/voice/focus/route"
import { GET as voiceStatus } from "../../../server/routes/api/audio/voice/route"
import { GET as audioInputs } from "../../../server/routes/api/audio/inputs/route"
import type { PipeRpcMethod } from "@clara/pipe"
import { errorMessage } from "@clara/shared"
import { GET as agentsList } from "../../../server/routes/api/agents/route"
import { GET as audioOutputs } from "../../../server/routes/api/audio/outputs/route"
import { GET as assetGet } from "../../../server/routes/api/assets/[id]/route"
import { GET as assetsList } from "../../../server/routes/api/assets/route"
import { GET as diagnosticsGet } from "../../../server/routes/api/diagnostics/route"
import { GET as fileRead } from "../../../server/routes/api/files/content/route"
import { GET as filesList } from "../../../server/routes/api/files/route"
import { GET as healthGet } from "../../../server/routes/api/health/route"
import { GET as identityGet } from "../../../server/routes/api/identity/route"
import { GET as identityVersions } from "../../../server/routes/api/identity/versions/route"
import { GET as memoryGet } from "../../../server/routes/api/memory/memories/[id]/route"
import { GET as memoryList } from "../../../server/routes/api/memory/memories/route"
import { GET as memoryStats } from "../../../server/routes/api/memory/stats/route"
import { GET as devicesList } from "../../../server/routes/api/pipe/devices/route"
import { GET as connectStatus } from "../../../server/routes/api/pipe/status/route"
import { GET as sessionReactions } from "../../../server/routes/api/sessions/[id]/reactions/route"
import { GET as skillGet } from "../../../server/routes/api/skills/[id]/route"
import { GET as skillsList } from "../../../server/routes/api/skills/route"
import { GET as toolsList } from "../../../server/routes/api/tools/route"
import { GET as profileGet } from "../../../server/routes/api/users/me/route"
import { isHttpError, type Cookies, type RequestEvent, type RequestHandler } from "$lib/server/http-kit"
import { loadSettings } from "$lib/server/core/settings"
import { getSessionsHandle } from "$lib/server/core/user-db"
import type { Settings } from "$lib/types/settings"
import { runWithUserContext } from "$lib/server/core/users"
import { activityVisibleToUser, recentActivity } from "$lib/server/observability/activity"
import { redactedSettings } from "$lib/server/sync/changelog"
import { chatSessionIsLocked, getPublicChatSession } from "$lib/server/chat/sessions"
import {
	lockSession,
	makeSessionPublic,
	markSessionPrivate,
	SessionLockedError,
	unlockSession,
} from "$lib/server/chat/privacy"

export interface RpcResult {
	ok: boolean
	result?: unknown
	error?: string
}

const MAX_RPC_RESULT_BYTES = 12 * 1024 * 1024
const emptyCookies: Cookies = {
	get: () => undefined,
	set: () => undefined,
	delete: () => undefined,
}

/**
 * Execute one allowlisted, side-effect-free Core read for a paired phone.
 * Route handlers are reused deliberately: web and Android therefore share
 * validation and response shapes without a loopback HTTP hop.
 */
export async function dispatchPipeRpc(
	userId: string,
	method: PipeRpcMethod,
	params: Record<string, unknown>,
): Promise<RpcResult> {
	try {
		const result = await runWithUserContext(userId, () => runRpc(userId, method, params))
		const serialized = JSON.stringify(result)
		if (Buffer.byteLength(serialized, "utf8") > MAX_RPC_RESULT_BYTES) {
			return { ok: false, error: "rpc_result_too_large" }
		}
		return { ok: true, result }
	} catch (err) {
		return { ok: false, error: stableError(err) }
	}
}

async function runRpc(userId: string, method: PipeRpcMethod, params: Record<string, unknown>): Promise<unknown> {
	switch (method) {
		case "audio.voiceFocus":
			return invoke(voiceFocus, userId, { body: params })
		case "audio.voiceStatus":
			return invoke(voiceStatus, userId, {
				query: { sessionId: optionalString(params.sessionId), clientId: optionalString(params.clientId) },
			})
		case "audio.inputs":
			return invoke(audioInputs, userId)
		case "audio.outputs":
			return invoke(audioOutputs, userId)
		case "profile.get":
			return invoke(profileGet, userId)
		case "identity.get":
			return invoke(identityGet, userId)
		case "identity.versions":
			return invoke(identityVersions, userId, { query: { target: paramString(params, "target") } })
		case "settings.get": {
			const settings = await loadSettings()
			return mobileSettingsSnapshot(settings)
		}
		case "agents.list":
			return invoke(agentsList, userId)
		case "skills.list":
			return invoke(skillsList, userId)
		case "skills.get":
			return invoke(skillGet, userId, { params: { id: paramString(params, "id") } })
		case "files.list":
			return invoke(filesList, userId, { query: { path: optionalString(params.path) ?? "" } })
		case "files.read":
			return invoke(fileRead, userId, { query: { path: paramString(params, "path") } })
		case "assets.list":
			return invoke(assetsList, userId, { query: { limit: optionalInteger(params.limit) ?? 100 } })
		case "assets.get":
			return invoke(assetGet, userId, {
				params: { id: paramString(params, "id") },
				query: { meta: 1 },
			})
		case "memory.stats":
			return invoke(memoryStats, userId)
		case "memory.list":
			return invoke(memoryList, userId, { query: memoryQuery(params) })
		case "memory.get":
			return invoke(memoryGet, userId, { params: { id: paramString(params, "id") } })
		case "diagnostics.get":
			return invoke(diagnosticsGet, userId)
		case "tools.list":
			return invoke(toolsList, userId)
		case "connect.status":
			return invoke(connectStatus, userId)
		case "connect.devices": {
			const result = await invoke(devicesList, userId)
			if (!isObject(result) || !Array.isArray(result.devices)) return result
			return { ...result, devices: result.devices.filter((device) => isObject(device) && device.user === userId) }
		}
		case "health.get":
			return invoke(healthGet, userId)
		case "sessions.reactions":
			return invoke(sessionReactions, userId, { params: { id: paramString(params, "sessionId") } })
		case "sessions.messages":
			return sessionMessagePage(params)
		case "sessions.private": {
			const sessionId = paramString(params, "sessionId")
			const password = requiredRawString(params, "password")
			try {
				if (!markSessionPrivate(sessionId, password)) throw new Error("session_not_found")
			} catch (err) {
				if (err instanceof SessionLockedError) throw new Error("session_locked", { cause: err })
				throw err
			}
			return getPublicChatSession(sessionId)
		}
		case "sessions.public": {
			const sessionId = paramString(params, "sessionId")
			try {
				if (!makeSessionPublic(sessionId)) throw new Error("session_not_found")
			} catch (err) {
				if (err instanceof SessionLockedError) throw new Error("session_locked", { cause: err })
				throw err
			}
			return getPublicChatSession(sessionId)
		}
		case "sessions.unlock": {
			const sessionId = paramString(params, "sessionId")
			const password = requiredRawString(params, "password")
			const result = unlockSession(sessionId, password)
			if (result === "not_found") throw new Error("session_not_found")
			if (result === "invalid") throw new Error("incorrect_password")
			return getPublicChatSession(sessionId)
		}
		case "sessions.lock": {
			const sessionId = paramString(params, "sessionId")
			if (!getPublicChatSession(sessionId)) throw new Error("session_not_found")
			lockSession(sessionId)
			return getPublicChatSession(sessionId)
		}
		case "activity.list": {
			const sinceSeq = optionalInteger(params.sinceSeq) ?? 0
			const limit = boundedInteger(params.limit, 100, 1, 500)
			return {
				events: recentActivity(sinceSeq)
					.filter((event) => activityVisibleToUser(event, userId))
					.slice(-limit),
			}
		}
		default:
			throw new Error("unknown_rpc_method")
	}
}

export function sessionMessagePage(
	params: Record<string, unknown>,
	db = getSessionsHandle().db,
): Record<string, unknown> {
	const sessionId = paramString(params, "sessionId")
	if (sessionId.length > 256) throw new Error("session_id_too_long")
	const limit = boundedInteger(params.limit, 100, 1, 200)
	const beforeId = optionalInteger(params.beforeId)
	if (beforeId !== undefined && beforeId < 1) throw new Error("before_id_out_of_range")
	const session = db
		.prepare(
			`SELECT id FROM sessions
			 WHERE id = ? AND COALESCE(json_extract(meta, '$.system.kind'), '') <> 'autonomy'`,
		)
		.get(sessionId)
	if (!session) throw new Error("session_not_found")
	if (chatSessionIsLocked(sessionId)) throw new Error("session_locked")
	const rows = (
		beforeId === undefined
			? db
					.prepare(
						`SELECT id, session_id, role, content, created_at FROM messages
						 WHERE session_id = ? AND kind = 'raw' AND message_has_content(content) = 1
						 ORDER BY id DESC LIMIT ?`,
					)
					.all(sessionId, limit + 1)
			: db
					.prepare(
						`SELECT id, session_id, role, content, created_at FROM messages
						 WHERE session_id = ? AND id < ? AND kind = 'raw' AND message_has_content(content) = 1
						 ORDER BY id DESC LIMIT ?`,
					)
					.all(sessionId, beforeId, limit + 1)
	) as Record<string, unknown>[]
	const hasMore = rows.length > limit
	const pageDescending = rows.slice(0, limit)
	const nextBeforeId = hasMore ? pageDescending.at(-1)?.id : null
	return {
		sessionId,
		messages: [...pageDescending].reverse(),
		nextBeforeId,
	}
}

interface InvokeOptions {
	body?: Record<string, unknown>
	params?: Record<string, string>
	query?: Record<string, string | number | boolean | undefined>
}

async function invoke(handler: RequestHandler, userId: string, options: InvokeOptions = {}): Promise<unknown> {
	const url = new URL("https://clara.local/")
	for (const [key, value] of Object.entries(options.query ?? {})) {
		if (value !== undefined) url.searchParams.set(key, String(value))
	}
	const event: RequestEvent = {
		request: new Request(
			url,
			options.body
				? {
						method: "POST",
						headers: { "content-type": "application/json" },
						body: JSON.stringify(options.body),
					}
				: undefined,
		),
		url,
		params: options.params ?? {},
		locals: { userId },
		cookies: emptyCookies,
	}
	const response = await handler(event)
	if (!response.ok) throw new Error(`rpc_http_${response.status}`)
	const contentType = response.headers.get("content-type") ?? ""
	if (!contentType.includes("application/json")) throw new Error("rpc_non_json_response")
	return response.json()
}

function memoryQuery(params: Record<string, unknown>): Record<string, string | number> {
	const query: Record<string, string | number> = {
		limit: boundedInteger(params.limit, 25, 1, 100),
		offset: boundedInteger(params.offset, 0, 0, Number.MAX_SAFE_INTEGER),
	}
	const search = optionalString(params.query)
	if (search) query.q = search
	const tags = Array.isArray(params.tags) ? params.tags.filter((tag): tag is string => typeof tag === "string") : []
	if (tags.length > 0) query.tag = tags.join(",")
	if (isObject(params.filters)) {
		for (const [key, value] of Object.entries(params.filters)) {
			if (/^[a-zA-Z0-9_.-]{1,64}$/.test(key) && typeof value === "string" && value.trim())
				query[key] = value.trim()
		}
	}
	return query
}

export function mobileSettingsSnapshot(settings: Settings): Record<string, unknown> {
	return {
		...redactedSettings(settings),
		device: redactSecrets({
			audioInputDevice: settings.audioInputDevice ?? "",
			audioOutputDevice: settings.audioOutputDevice ?? "",
			audioAutoPlay: settings.audioAutoPlay !== false,
			speechVolume: settings.speechVolume ?? 1,
			breathingVolume: settings.breathingVolume ?? 0.25,
			wakeWord: settings.wakeWord,
			llmBaseUrl: settings.llmBaseUrl,
			llmApiKey: settings.llmApiKey,
			defaultModel: settings.defaultModel,
			urlSummarizerBaseUrl: settings.urlSummarizerBaseUrl,
			browserSearchBaseUrl: settings.browserSearchBaseUrl,
			activityHeartbeatMs: settings.activityHeartbeatMs,
			mcpServers: settings.mcpServers,
			toolPermissions: settings.toolPermissions,
			toolIntentGuard: settings.toolIntentGuard,
			autonomy: settings.autonomy,
			soulUpdate: settings.soulUpdate,
			pipe: settings.pipe,
			memoryStore: settings.memoryStore,
		}),
	}
}

function redactSecrets(value: unknown, key = ""): unknown {
	if (Array.isArray(value)) return value.map((item) => redactSecrets(item))
	if (!isObject(value)) return value
	const out: Record<string, unknown> = {}
	for (const [childKey, childValue] of Object.entries(value)) {
		const path = key ? `${key}.${childKey}` : childKey
		if (/(api.?key|token|secret|password|authorization|cookie)/i.test(path)) {
			out[`${childKey}Configured`] = typeof childValue === "string" ? childValue.length > 0 : childValue != null
			continue
		}
		out[childKey] = redactSecrets(childValue, path)
	}
	return out
}

function stableError(err: unknown): string {
	if (isHttpError(err)) return `http_${err.status}_${slug(errorMessage(err.body))}`
	return slug(errorMessage(err, "rpc_failed"))
}

function slug(value: string): string {
	return (
		value
			.toLowerCase()
			.replace(/[^a-z0-9]+/g, "_")
			.replace(/^_+|_+$/g, "")
			.slice(0, 96) || "rpc_failed"
	)
}

function paramString(params: Record<string, unknown>, key: string): string {
	const value = optionalString(params[key])
	if (!value) throw new Error(`${key}_required`)
	return value
}

function requiredRawString(params: Record<string, unknown>, key: string): string {
	const value = params[key]
	if (typeof value !== "string" || value.length === 0) throw new Error(`${key}_required`)
	return value
}

function optionalString(value: unknown): string | undefined {
	return typeof value === "string" && value.trim() ? value.trim() : undefined
}

function optionalInteger(value: unknown): number | undefined {
	return typeof value === "number" && Number.isSafeInteger(value) ? value : undefined
}

function boundedInteger(value: unknown, fallback: number, min: number, max: number): number {
	const parsed = optionalInteger(value) ?? fallback
	if (parsed < min || parsed > max) throw new Error("integer_out_of_range")
	return parsed
}

function isObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value)
}
