import { json } from "@sveltejs/kit"
import { loadTelegramConfig, telegramStatus } from "$lib/server/telegram"

export async function GET() {
	const config = await loadTelegramConfig()
	return json(telegramStatus(config))
}
