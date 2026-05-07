import { error, json, type RequestEvent } from "@sveltejs/kit"
import { loadTelegramConfig, sendTelegramMessage } from "$lib/server/integrations/telegram"

export async function POST({ request }: RequestEvent) {
	const body = await request.json().catch(() => ({})) as Record<string, unknown>
	const text = typeof body.text === "string" ? body.text.trim() : ""
	if (!text) error(400, "text is required")
	const config = await loadTelegramConfig()
	const result = await sendTelegramMessage(text, {
		config,
		silent: body.silent === true,
	})
	const { chatId: _chatId, ...safeResult } = result
	return json(safeResult)
}
