import { errorMessage } from "@clara/shared"
import { startAutonomy } from "$lib/server/autonomy/service"
import { startPipeEdge } from "$lib/server/edge"
import { loadDeviceSettings } from "$lib/server/core/settings"
import { startActivityHeartbeat } from "$lib/server/observability/activity"
import { startSoulUpdate } from "$lib/server/soul/update"
import { registerMobileNotificationMirror } from "$lib/server/notifications/chat-mirror"
import { startAutomationScheduler } from "$lib/server/automations/scheduler"
import { startAutomationEventDispatcher } from "$lib/server/automations/dispatcher"
import { startClaraAutomationEventBridge } from "$lib/server/automations/clara-events"
import { reconcileMcpPool } from "$lib/server/integrations/mcp-pool"
import { configureVoiceListener } from "$lib/server/audio/voice-listener"
import { configureDefaultBreathing } from "$lib/server/integrations/breathing"

import { startChatMessageQueue } from "$lib/server/chat/message-queue"
import { startToolJobs } from "$lib/server/tools/jobs/service"

let started = false

export function startBackgroundServices(): void {
	if (started) return
	started = true
	startToolJobs()
	startChatMessageQueue()
	void configureVoiceListener().catch(() => console.error("Failed to configure voice listener"))
	void configureDefaultBreathing().catch((err: unknown) =>
		console.error("Failed to configure default breathing:", errorMessage(err)),
	)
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
	registerMobileNotificationMirror()
	startPipeEdge()
}
