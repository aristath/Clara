import { omit } from "@clara/shared"
import { error, json, type RequestEvent } from "$lib/server/http-kit"
import { loadTelegramConfig, sendTelegramMessage } from "$lib/server/integrations/telegram"
import { readOptionalJsonObjectBody } from "$lib/server/http"

export async function POST({ request }: RequestEvent) {
	const body = await readOptionalJsonObjectBody(request)
	const text = typeof body.text === "string" ? body.text.trim() : ""
	if (!text) error(400, "text is required")
	const config = await loadTelegramConfig()
	const result = await sendTelegramMessage(text, {
		config,
		silent: body.silent === true,
	})
	// chatId is the user's private Telegram id — never echo it back in the API response.
	return json(omit(result, "chatId"))
}
