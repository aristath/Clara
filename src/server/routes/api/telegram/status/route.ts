import { json } from "$lib/server/http-kit"
import { loadTelegramConfig, telegramStatus } from "$lib/server/integrations/telegram"

export async function GET() {
	const config = await loadTelegramConfig()
	return json(telegramStatus(config))
}
