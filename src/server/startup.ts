import { errorMessage } from "@clara/shared"
import { startAutonomy } from "$lib/server/autonomy/service"
import { startPipeEdge } from "$lib/server/edge"
import { loadDeviceSettings } from "$lib/server/core/settings"
import { startTelegramBridge } from "$lib/server/integrations/telegram-bridge"
import { registerTelegramMirror } from "$lib/server/integrations/telegram-mirror"
import { startActivityHeartbeat } from "$lib/server/observability/activity"
import { startSoulUpdate } from "$lib/server/soul/update"
import { registerMobileNotificationMirror } from "$lib/server/notifications/chat-mirror"
import { startAutomationScheduler } from "$lib/server/automations/scheduler"
import { startAutomationEventDispatcher } from "$lib/server/automations/dispatcher"
import { startClaraAutomationEventBridge } from "$lib/server/automations/clara-events"
import { reconcileMcpPool } from "$lib/server/integrations/mcp-pool"

let started = false

export function startBackgroundServices(): void {
	if (started) return
	started = true
	startClaraAutomationEventBridge()

	try {
		const settings = loadDeviceSettings()
		startActivityHeartbeat(settings.activityHeartbeatMs)
		reconcileMcpPool(settings.mcpServers ?? [])
	} catch (err) {
		console.error("Failed to load activity heartbeat settings:", errorMessage(err))
		startActivityHeartbeat()
	}
	startAutonomy()
	startAutomationScheduler()
	startAutomationEventDispatcher()
	startSoulUpdate()
	registerTelegramMirror()
	registerMobileNotificationMirror()
	startTelegramBridge()
	startPipeEdge()
}
