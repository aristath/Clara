import { describe, expect, it, vi } from "vitest"
import {
	isAllowedTelegramUpdate,
	sendTelegramMessage,
	splitTelegramText,
	telegramMessageText,
	telegramStatus,
	type TelegramConfig,
	type TelegramUpdate,
} from "./telegram"

function config(overrides: Partial<TelegramConfig> = {}): TelegramConfig {
	return {
		enabled: true,
		botToken: "123456:secret-token",
		users: {
			"123456789": { userId: "user-1", chatId: "123456789" },
		},
		sessionName: "Remote",
		autoRespond: true,
		assistantBaseUrl: "http://127.0.0.1:3000",
		apiRoot: "https://api.telegram.org",
		pollTimeoutSeconds: 25,
		pollIntervalMs: 1000,
		replyChunkLimit: 20,
		pairingCode: "PAIR",
		...overrides,
	}
}

describe("telegram helpers", () => {
	it("redacts sensitive status fields", () => {
		const status = telegramStatus(config())
		expect(status.configured).toBe(true)
		expect(status.botToken).toBe("123456...oken")
		expect(status.users["123456789"]).toEqual({ userId: "user-1", chatId: "[configured]" })
	})

	it("checks numeric sender IDs and ignores bots", () => {
		const update: TelegramUpdate = {
			update_id: 1,
			message: { text: "hello", from: { id: 123456789 }, chat: { id: 123456789 } },
		}
		expect(isAllowedTelegramUpdate(update, config())).toBe(true)
		expect(isAllowedTelegramUpdate({ ...update, message: { ...update.message!, from: { id: 1 } } }, config())).toBe(
			false,
		)
		expect(
			isAllowedTelegramUpdate(
				{ ...update, message: { ...update.message!, from: { id: 123456789, is_bot: true } } },
				config(),
			),
		).toBe(false)
	})

	it("extracts text with caption fallback", () => {
		expect(telegramMessageText({ update_id: 1, message: { text: " hi " } })).toBe("hi")
		expect(telegramMessageText({ update_id: 1, message: { caption: " photo " } })).toBe("photo")
	})

	it("splits long messages before sending", async () => {
		const calls: unknown[] = []
		const fetchImpl = vi.fn((_url: string | URL | Request, init?: RequestInit) => {
			calls.push(JSON.parse(init?.body as string))
			return Promise.resolve(
				new Response(JSON.stringify({ ok: true, result: { message_id: calls.length } }), { status: 200 }),
			)
		}) as unknown as typeof fetch

		const result = await sendTelegramMessage("alpha beta gamma delta epsilon", { config: config(), fetchImpl })
		expect(result.ok).toBe(true)
		expect(result.chunks).toBeGreaterThan(1)
		expect(fetchImpl).toHaveBeenCalledTimes(result.chunks)
		expect(calls).toEqual(expect.arrayContaining([expect.objectContaining({ chat_id: "123456789" })]))
	})

	it("skips sends when disabled or incomplete", async () => {
		const result = await sendTelegramMessage("hello", { config: config({ enabled: false }) })
		expect(result.ok).toBe(false)
		expect(result.skipped).toBe(true)
	})

	it("keeps chunks inside Telegram limits", () => {
		const chunks = splitTelegramText("a".repeat(9000), 3900)
		expect(chunks.length).toBe(3)
		expect(chunks.every((chunk) => chunk.length <= 3900)).toBe(true)
	})
})
