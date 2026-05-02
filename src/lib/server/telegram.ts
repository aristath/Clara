import { mkdir, readFile, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import { currentUserId, DEFAULT_USER_ID, SHARED_DIR } from "./user-context"

export const TELEGRAM_CONFIG_PATH = join(SHARED_DIR, "telegram.json")
export const TELEGRAM_LEGACY_CONFIG_PATH = join(homedir(), ".assistant", "telegram.json")
export const TELEGRAM_STATE_PATH = join(SHARED_DIR, "telegram-state.json")
export const TELEGRAM_LEGACY_STATE_PATH = join(homedir(), ".assistant", "telegram-state.json")

const DEFAULT_API_ROOT = "https://api.telegram.org"
const DEFAULT_SESSION_NAME = "Remote"
const DEFAULT_POLL_TIMEOUT_SECONDS = 25
const DEFAULT_POLL_INTERVAL_MS = 1000
const DEFAULT_REPLY_CHUNK_LIMIT = 3900

export interface TelegramConfig {
	enabled: boolean
	botToken: string
	users: Record<string, TelegramUserRoute>
	sessionName: string
	autoRespond: boolean
	assistantBaseUrl: string
	apiRoot: string
	pollTimeoutSeconds: number
	pollIntervalMs: number
	replyChunkLimit: number
	pairingCode?: string
}

export interface TelegramUserRoute {
	userId: string
	chatId: string
	label?: string
}

export interface TelegramState {
	lastUpdateId: number | null
}

export interface TelegramSendResult {
	ok: boolean
	skipped?: boolean
	message?: string
	chunks: number
	chatId?: string
}

interface TelegramApiResult<T> {
	ok: boolean
	result?: T
	description?: string
	error_code?: number
}

export interface TelegramUpdate {
	update_id: number
	message?: {
		message_id?: number
		text?: string
		caption?: string
		chat?: { id?: number | string; type?: string }
		from?: { id?: number | string; is_bot?: boolean; username?: string; first_name?: string }
	}
}

function asString(value: unknown): string {
	return typeof value === "string" ? value.trim() : value === undefined || value === null ? "" : String(value).trim()
}

function asPositiveNumber(value: unknown, fallback: number): number {
	const num = typeof value === "number" ? value : Number(value)
	return Number.isFinite(num) && num > 0 ? Math.floor(num) : fallback
}

function assistantBaseUrlFromEnv(): string {
	if (process.env.ASSISTANT_BASE_URL?.trim()) return process.env.ASSISTANT_BASE_URL.trim().replace(/\/+$/, "")
	if (process.env.ORIGIN?.trim()) return process.env.ORIGIN.trim().replace(/\/+$/, "")
	return `http://127.0.0.1:${process.env.PORT?.trim() || "3000"}`
}

export async function loadTelegramConfig(path = TELEGRAM_CONFIG_PATH): Promise<TelegramConfig> {
	let raw: Record<string, unknown> = {}
	try {
		raw = JSON.parse(await readFile(path, "utf-8")) as Record<string, unknown>
	} catch {
		try {
			raw = JSON.parse(await readFile(TELEGRAM_LEGACY_CONFIG_PATH, "utf-8")) as Record<string, unknown>
		} catch {
			raw = {}
		}
	}

	const botToken = asString(raw.botToken) || asString(process.env.TELEGRAM_BOT_TOKEN)
	const allowedUserId = asString(raw.allowedUserId) || asString(process.env.TELEGRAM_ALLOWED_USER_ID)
	const legacyChatId = asString(raw.chatId) || allowedUserId
	const envEnabled = /^(1|true|yes)$/i.test(process.env.TELEGRAM_ENABLED ?? "")
	const users = parseTelegramUsers(raw.users)
	if (allowedUserId && !users[allowedUserId]) {
		users[allowedUserId] = { userId: DEFAULT_USER_ID, chatId: legacyChatId || allowedUserId }
	}

	return {
		enabled: typeof raw.enabled === "boolean" ? raw.enabled : envEnabled,
		botToken,
		users,
		sessionName: asString(raw.sessionName) || DEFAULT_SESSION_NAME,
		autoRespond: typeof raw.autoRespond === "boolean" ? raw.autoRespond : true,
		assistantBaseUrl: (asString(raw.assistantBaseUrl) || assistantBaseUrlFromEnv()).replace(/\/+$/, ""),
		apiRoot: (asString(raw.apiRoot) || DEFAULT_API_ROOT).replace(/\/+$/, ""),
		pollTimeoutSeconds: asPositiveNumber(raw.pollTimeoutSeconds, DEFAULT_POLL_TIMEOUT_SECONDS),
		pollIntervalMs: asPositiveNumber(raw.pollIntervalMs, DEFAULT_POLL_INTERVAL_MS),
		replyChunkLimit: asPositiveNumber(raw.replyChunkLimit, DEFAULT_REPLY_CHUNK_LIMIT),
		pairingCode: asString(raw.pairingCode) || asString(process.env.TELEGRAM_PAIRING_CODE) || undefined,
	}
}

export async function saveTelegramConfig(config: TelegramConfig, path = TELEGRAM_CONFIG_PATH): Promise<void> {
	await mkdir(dirname(path), { recursive: true })
	await writeFile(path, JSON.stringify(config, null, 2), "utf-8")
}

export function telegramConfigured(config: TelegramConfig): boolean {
	return Boolean(config.enabled && config.botToken && Object.keys(config.users).length > 0)
}

export function redactTelegramToken(token: string): string {
	if (!token) return ""
	if (token.length <= 10) return "[configured]"
	return `${token.slice(0, 6)}...${token.slice(-4)}`
}

export function telegramStatus(config: TelegramConfig) {
	return {
		enabled: config.enabled,
		configured: telegramConfigured(config),
		botToken: redactTelegramToken(config.botToken),
		users: Object.fromEntries(Object.entries(config.users).map(([telegramUserId, route]) => [
			telegramUserId,
			{ userId: route.userId, chatId: route.chatId ? "[configured]" : "" },
		])),
		sessionName: config.sessionName,
		autoRespond: config.autoRespond,
		assistantBaseUrl: config.assistantBaseUrl,
		apiRoot: config.apiRoot,
		pollTimeoutSeconds: config.pollTimeoutSeconds,
		pollIntervalMs: config.pollIntervalMs,
		pairingEnabled: Boolean(config.pairingCode),
		configPath: TELEGRAM_CONFIG_PATH,
	}
}

export async function loadTelegramState(path = TELEGRAM_STATE_PATH): Promise<TelegramState> {
	try {
		const raw = JSON.parse(await readFile(path, "utf-8")) as Record<string, unknown>
		const lastUpdateId = typeof raw.lastUpdateId === "number" && Number.isFinite(raw.lastUpdateId)
			? Math.floor(raw.lastUpdateId)
			: null
		return { lastUpdateId }
	} catch {
		try {
			const raw = JSON.parse(await readFile(TELEGRAM_LEGACY_STATE_PATH, "utf-8")) as Record<string, unknown>
			const lastUpdateId = typeof raw.lastUpdateId === "number" && Number.isFinite(raw.lastUpdateId)
				? Math.floor(raw.lastUpdateId)
				: null
			return { lastUpdateId }
		} catch {
			return { lastUpdateId: null }
		}
	}
}

export async function saveTelegramState(state: TelegramState, path = TELEGRAM_STATE_PATH): Promise<void> {
	await mkdir(dirname(path), { recursive: true })
	await writeFile(path, JSON.stringify(state, null, 2), "utf-8")
}

async function telegramApi<T>(
	config: TelegramConfig,
	method: string,
	body: Record<string, unknown>,
	fetchImpl: typeof fetch = fetch,
): Promise<T> {
	if (!config.botToken) throw new Error("Telegram bot token is not configured")
	const res = await fetchImpl(`${config.apiRoot}/bot${config.botToken}/${method}`, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify(body),
	})
	const payload = await res.json().catch(() => ({})) as TelegramApiResult<T>
	if (!res.ok || !payload.ok) {
		throw new Error(payload.description || `Telegram ${method} failed with HTTP ${res.status}`)
	}
	return payload.result as T
}

export function splitTelegramText(text: string, limit = DEFAULT_REPLY_CHUNK_LIMIT): string[] {
	const normalized = text.trim() || "(empty message)"
	const max = Math.max(1, Math.min(4096, Math.floor(limit)))
	if (normalized.length <= max) return [normalized]

	const chunks: string[] = []
	let rest = normalized
	while (rest.length > max) {
		let cut = rest.lastIndexOf("\n", max)
		if (cut < max * 0.5) cut = rest.lastIndexOf(" ", max)
		if (cut < max * 0.5) cut = max
		chunks.push(rest.slice(0, cut).trim())
		rest = rest.slice(cut).trim()
	}
	if (rest) chunks.push(rest)
	return chunks
}

export async function sendTelegramMessage(
	text: string,
	opts: { config?: TelegramConfig; chatId?: string; userId?: string; fetchImpl?: typeof fetch; silent?: boolean } = {},
): Promise<TelegramSendResult> {
	const config = opts.config ?? await loadTelegramConfig()
	const chatId = opts.chatId || telegramChatIdForUser(config, opts.userId ?? currentUserId())
	if (!telegramConfigured(config) || !chatId) {
		return { ok: false, skipped: true, message: "Telegram is not enabled or configured.", chunks: 0 }
	}

	const chunks = splitTelegramText(text, config.replyChunkLimit)
	for (const chunk of chunks) {
		await telegramApi(config, "sendMessage", {
			chat_id: chatId,
			text: chunk,
			disable_notification: opts.silent === true,
		}, opts.fetchImpl)
	}
	return { ok: true, chunks: chunks.length, chatId }
}

export async function deleteTelegramWebhook(config: TelegramConfig, fetchImpl: typeof fetch = fetch): Promise<void> {
	await telegramApi(config, "deleteWebhook", { drop_pending_updates: false }, fetchImpl)
}

export async function getTelegramUpdates(
	config: TelegramConfig,
	offset: number | null,
	fetchImpl: typeof fetch = fetch,
): Promise<TelegramUpdate[]> {
	return telegramApi<TelegramUpdate[]>(config, "getUpdates", {
		offset: offset ?? undefined,
		timeout: config.pollTimeoutSeconds,
		allowed_updates: ["message"],
	}, fetchImpl)
}

export function isAllowedTelegramUpdate(update: TelegramUpdate, config: TelegramConfig): boolean {
	const fromId = asString(update.message?.from?.id)
	return Boolean(fromId && config.users[fromId] && !update.message?.from?.is_bot)
}

export function telegramRouteForUpdate(update: TelegramUpdate, config: TelegramConfig): TelegramUserRoute | null {
	const fromId = asString(update.message?.from?.id)
	return fromId ? config.users[fromId] ?? null : null
}

export function telegramChatIdForUser(config: TelegramConfig, userId: string): string {
	const route = Object.values(config.users).find((candidate) => candidate.userId === userId)
	return route?.chatId ?? ""
}

export function telegramMessageText(update: TelegramUpdate): string {
	return asString(update.message?.text) || asString(update.message?.caption)
}

export function telegramChatId(update: TelegramUpdate): string {
	return asString(update.message?.chat?.id)
}

function parseTelegramUsers(value: unknown): Record<string, TelegramUserRoute> {
	if (!value || typeof value !== "object" || Array.isArray(value)) return {}
	const users: Record<string, TelegramUserRoute> = {}
	for (const [telegramUserId, rawRoute] of Object.entries(value as Record<string, unknown>)) {
		if (!rawRoute || typeof rawRoute !== "object" || Array.isArray(rawRoute)) continue
		const route = rawRoute as Record<string, unknown>
		const userId = asString(route.userId)
		const chatId = asString(route.chatId) || telegramUserId
		if (!telegramUserId || !userId || !chatId) continue
		users[telegramUserId] = {
			userId,
			chatId,
			label: asString(route.label) || undefined,
		}
	}
	return users
}
