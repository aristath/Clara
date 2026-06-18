import { errorMessage } from "@clara/shared"
import { startAvatarExpressionController } from "$lib/server/avatar/controller"
import { startAutonomy } from "$lib/server/autonomy/service"
import { loadDeviceSettings } from "$lib/server/core/settings"
import { startTelegramBridge } from "$lib/server/integrations/telegram-bridge"
import { registerTelegramMirror } from "$lib/server/integrations/telegram-mirror"
import { startActivityHeartbeat } from "$lib/server/observability/activity"
import { ensureSchedulerStarted } from "$lib/server/scheduling/scheduler"

let started = false

export function startBackgroundServices(): void {
	if (started) return
	started = true

	try {
		const settings = loadDeviceSettings()
		startActivityHeartbeat(settings.activityHeartbeatMs)
	} catch (err) {
		console.error("Failed to load activity heartbeat settings:", errorMessage(err))
		startActivityHeartbeat()
	}
	startAvatarExpressionController()
	startAutonomy()
	registerTelegramMirror()
	startTelegramBridge()
	void ensureSchedulerStarted().catch((err: unknown) => {
		console.error("Failed to start scheduler:", err instanceof Error ? err.message : String(err))
	})
}
