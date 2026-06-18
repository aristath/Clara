import { db, stmts } from "../core/user-db"
import {
	deleteTelegramWebhook,
	getTelegramUpdates,
	isAllowedTelegramUpdate,
	loadTelegramConfig,
	loadTelegramState,
	saveTelegramState,
	saveTelegramConfig,
	sendTelegramMessage,
	telegramChatId,
	telegramConfigured,
	telegramMessageText,
	telegramRouteForUpdate,
	telegramStatus,
	type TelegramConfig,
	type TelegramUpdate,
} from "./telegram"
import { parseStoredContent, serializeContent, textContent, type ChatMessage } from "$lib/types/chat"
import {
	ensureUserDir,
	labelFromUserId,
	loadProfiles,
	runWithUserContext,
	sanitizeUserId,
	saveProfiles,
} from "../core/users"
import { queueChatEmbeddingIndex } from "../chat/search"
import { errorMessage, stripToolTraceBlocks } from "@clara/shared"
import { parseChatStreamLine, STRUCTURED_CHAT_STREAM_HEADER, STRUCTURED_CHAT_STREAM_VALUE } from "$lib/chat-stream"
import { serviceAuthHeaders } from "../core/service-auth"

let started = false
let stopping = false

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms))
}

function getOrCreateRemoteSession(config: TelegramConfig): string {
	const existing = stmts.getActiveSessionByName.get(config.sessionName) as { id: string } | undefined
	if (existing?.id) return existing.id

	const id = crypto.randomUUID()
	const now = Date.now()
	stmts.insertSession.run(id, config.sessionName, now, now, null)
	return id
}

function appendUserMessage(sessionId: string, text: string): void {
	const now = Date.now()
	db.transaction(() => {
		stmts.insertMessage.run(sessionId, "user", serializeContent(textContent(text)), now)
		stmts.bumpSession.run(now, sessionId)
	})()
	queueChatEmbeddingIndex()
}

function loadChatMessages(sessionId: string): ChatMessage[] {
	const rows = stmts.loadMessages.all(sessionId) as { id: number; role: "user" | "assistant"; content: string }[]
	return rows
		.filter((row) => row.role === "user" || row.role === "assistant")
		.map((row) => ({ id: row.id, role: row.role, content: parseStoredContent(row.content) }))
}

function visibleTelegramReply(text: string): string {
	const cleaned = stripToolTraceBlocks(
		text.replace(/<think>[\s\S]*?<\/think>/g, "").replace(/<think>[\s\S]*/g, ""),
	).trim()
	return cleaned
}

async function requestAssistantReply(
	config: TelegramConfig,
	sessionId: string,
	chatId: string,
	userId: string,
): Promise<void> {
	const messages = loadChatMessages(sessionId)
	const res = await fetch(`${config.assistantBaseUrl}/api/chat`, {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			[STRUCTURED_CHAT_STREAM_HEADER]: STRUCTURED_CHAT_STREAM_VALUE,
			...serviceAuthHeaders(userId),
		},
		body: JSON.stringify({ sessionId, messages }),
	})

	if (res.status === 409) {
		await sendTelegramMessage("A chat run is already active. Send /stop to cancel it, then try again.", {
			config,
			chatId,
		})
		return
	}
	if (!res.ok) {
		const detail = await res.text().catch(() => "")
		throw new Error(`Assistant chat request failed with ${res.status}${detail ? `: ${detail.slice(0, 300)}` : ""}`)
	}
	if (!res.body) {
		await sendTelegramMessage("Assistant response started, but no response stream was returned.", {
			config,
			chatId,
		})
		return
	}

	let reply = ""
	let terminalError = ""
	let buffer = ""
	const decoder = new TextDecoder()
	const consumeLine = (line: string) => {
		const event = parseChatStreamLine(line)
		if (!event) return
		if (event.type === "text") reply += event.text
		else if (event.type === "error") terminalError = event.error
	}

	for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
		buffer += decoder.decode(chunk, { stream: true })
		const lines = buffer.split("\n")
		buffer = lines.pop() ?? ""
		for (const line of lines) consumeLine(line)
	}
	buffer += decoder.decode()
	if (buffer.trim()) consumeLine(buffer)
	const visible = terminalError ? `Assistant error: ${terminalError}` : visibleTelegramReply(reply)
	await sendTelegramMessage(visible || "Done.", { config, chatId })
}

async function stopAssistantReply(
	config: TelegramConfig,
	sessionId: string,
	chatId: string,
	userId: string,
): Promise<void> {
	const res = await fetch(`${config.assistantBaseUrl}/api/chat?sessionId=${encodeURIComponent(sessionId)}`, {
		method: "DELETE",
		headers: serviceAuthHeaders(userId),
	})
	if (res.status === 204) {
		await sendTelegramMessage("Stopped the active Clara run.", { config, chatId })
		return
	}
	await sendTelegramMessage("No active Clara run is attached to the Remote chat.", { config, chatId })
}

async function handleCommand(config: TelegramConfig, text: string, chatId: string, userId: string): Promise<boolean> {
	const command = text.trim().split(/\s+/, 1)[0]?.toLowerCase()
	if (!command?.startsWith("/")) return false
	const sessionId = getOrCreateRemoteSession(config)
	if (command === "/start" || command === "/help") {
		await sendTelegramMessage(
			[
				"Remote Clara bridge is connected.",
				"",
				"Commands:",
				"/status - show bridge status",
				"/stop - cancel the active Remote chat run",
				"/help - show this message",
				"",
				"Send a normal message to continue the Remote chat.",
			].join("\n"),
			{ config, chatId },
		)
		return true
	}
	if (command === "/status") {
		const status = telegramStatus(config)
		await sendTelegramMessage(
			[
				"Clara bridge status:",
				`enabled: ${status.enabled}`,
				`configured: ${status.configured}`,
				`autoRespond: ${status.autoRespond}`,
				`session: ${status.sessionName}`,
				`assistantBaseUrl: ${status.assistantBaseUrl}`,
			].join("\n"),
			{ config, chatId },
		)
		return true
	}
	if (command === "/stop") {
		await stopAssistantReply(config, sessionId, chatId, userId)
		return true
	}
	await sendTelegramMessage("Unknown command. Send /help for available commands.", { config, chatId })
	return true
}

export async function handleTelegramUpdate(update: TelegramUpdate, config: TelegramConfig): Promise<void> {
	const route = telegramRouteForUpdate(update, config)
	if (!route) {
		await maybePairTelegramUser(update, config)
		return
	}
	if (!isAllowedTelegramUpdate(update, config)) return
	const text = telegramMessageText(update)
	const chatId = telegramChatId(update) || route.chatId
	if (!text) return

	await runWithUserContext(route.userId, async () => {
		if (await handleCommand(config, text, chatId, route.userId)) return

		const sessionId = getOrCreateRemoteSession(config)
		appendUserMessage(sessionId, text)

		if (!config.autoRespond) {
			await sendTelegramMessage("Saved to the Remote chat. Auto-response is disabled.", { config, chatId })
			return
		}
		await requestAssistantReply(config, sessionId, chatId, route.userId)
	})
}

async function maybePairTelegramUser(update: TelegramUpdate, config: TelegramConfig): Promise<void> {
	const text = telegramMessageText(update)
	const chatId = telegramChatId(update)
	const fromId = update.message?.from?.id ? String(update.message.from.id) : ""
	if (!text.startsWith("/pair") || !chatId || !fromId || update.message?.from?.is_bot) return

	const parts = text.trim().split(/\s+/)
	if (parts.length < 3) {
		await sendTelegramMessage("Pairing failed. Use /pair <profile> <code>.", { config, chatId })
		return
	}
	const requestedUserId = sanitizeUserId(parts[1] ?? "")
	const code = parts[2] ?? ""
	if (!config.pairingCode || !requestedUserId || code !== config.pairingCode) {
		await sendTelegramMessage("Pairing failed. Use /pair <profile> <code>.", { config, chatId })
		return
	}

	config.users[fromId] = { userId: requestedUserId, chatId }
	await saveTelegramConfig(config)
	ensureUserDir(requestedUserId)
	const profiles = await loadProfiles()
	if (!profiles.some((profile) => profile.id === requestedUserId)) {
		await saveProfiles([...profiles, { id: requestedUserId, label: labelFromUserId(requestedUserId) }])
	}
	await sendTelegramMessage(`Paired Telegram with profile '${requestedUserId}'.`, { config, chatId })
}

export function startTelegramBridge(): void {
	if (started || process.env.NODE_ENV === "test" || process.env.VITEST) return
	started = true
	void runTelegramBridge()
}

export function stopTelegramBridgeForTests(): void {
	stopping = true
	started = false
}

async function runTelegramBridge(): Promise<void> {
	const config = await loadTelegramConfig()
	if (!telegramConfigured(config)) return

	console.info("[telegram] starting long-poll bridge")
	try {
		await deleteTelegramWebhook(config)
	} catch (err: unknown) {
		console.warn(`[telegram] deleteWebhook failed; polling will retry anyway: ${errorMessage(err)}`)
	}

	let state = await loadTelegramState()
	while (!stopping) {
		try {
			const offset = state.lastUpdateId === null ? null : state.lastUpdateId + 1
			const updates = await getTelegramUpdates(config, offset)
			for (const update of updates) {
				state = { lastUpdateId: update.update_id }
				await saveTelegramState(state)
				try {
					await handleTelegramUpdate(update, config)
				} catch (err: unknown) {
					const message = errorMessage(err)
					console.error(`[telegram] update ${update.update_id} failed: ${message}`)
					const route = telegramRouteForUpdate(update, config)
					const chatId = telegramChatId(update) || route?.chatId
					if (isAllowedTelegramUpdate(update, config) && chatId) {
						await sendTelegramMessage(`Assistant bridge error: ${message}`, { config, chatId }).catch(
							() => {
								// Best-effort error notification; if it also fails we have nothing more to report.
							},
						)
					}
				}
			}
		} catch (err: unknown) {
			console.warn(`[telegram] polling failed: ${errorMessage(err)}`)
			await sleep(Math.max(config.pollIntervalMs, 5000))
			continue
		}
		await sleep(config.pollIntervalMs)
	}
}
