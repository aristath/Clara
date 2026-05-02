import { building } from "$app/environment"
import { startTelegramBridge } from "$lib/server/telegram-bridge"

if (!building) startTelegramBridge()
