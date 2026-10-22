import { installInnerRecipes } from "$lib/server/inner-voice/instructions"
import { installSoundRecipe } from "$lib/server/shortcodes/sounds"
import { shutdownSoundPlayback } from "$lib/server/integrations/sound-renderer"
import { startMemoryRecall, stopMemoryRecall } from "$lib/server/memory/context"
import { startPhoneNotificationRecovery, stopPhoneNotificationRecovery } from "$lib/server/phone-notifications/recovery"
import { startPhoneContactRecovery, stopPhoneContactRecovery } from "$lib/server/phone-contacts/recovery"
import { shutdownAudioPlayback } from "$lib/server/integrations/audio-output"
import { stopChatRuns } from "$lib/server/chat/run-state"
import { startChatCompaction, stopChatCompaction } from "$lib/server/chat/compaction-service"
import { shutdownHimalaya } from "$lib/server/integrations/himalaya"
import { shutdownPlaybackMeter } from "$lib/server/integrations/playback-meter"
import { shutdownInputMeter } from "$lib/server/integrations/input-meter"
import { lightingController } from "$lib/server/lighting/controller"
import { errorMessage } from "@clara/shared"
import { startAutonomy, stopAutonomy } from "$lib/server/autonomy/service"
import { startInnerVoice, stopInnerVoice } from "$lib/server/inner-voice/service"
import { startPipeEdge, stopPipeEdge } from "$lib/server/edge"
import { loadDeviceSettings } from "$lib/server/core/settings"
import { startActivityHeartbeat, stopActivityHeartbeat } from "$lib/server/observability/activity"
import { startSoulUpdate, stopSoulUpdate } from "$lib/server/soul/update"
import {
	registerMobileNotificationMirror,
	unregisterMobileNotificationMirror,
} from "$lib/server/notifications/chat-mirror"
import { startAutomationScheduler, stopAutomationScheduler } from "$lib/server/automations/scheduler"
import { startAutomationEventDispatcher, stopAutomationEventDispatcher } from "$lib/server/automations/dispatcher"
import { startClaraAutomationEventBridge, stopClaraAutomationEventBridge } from "$lib/server/automations/clara-events"
import { reconcileMcpPool, shutdownPool } from "$lib/server/integrations/mcp-pool"
import { configureVoiceListener, shutdownVoiceListener } from "$lib/server/audio/voice-listener"
import { configureDefaultBreathing, shutdownBreathing } from "$lib/server/integrations/breathing"

import { startChatMessageQueue, stopChatMessageQueue } from "$lib/server/chat/message-queue"
import { startToolJobs, stopToolJobs } from "$lib/server/tools/jobs/service"
import { ensurePlaybookQueueStarted, stopPlaybookQueue } from "$lib/server/playbooks/queue-worker"

let started = false

export function startBackgroundServices(): void {
	if (started) return
	installInnerRecipes()
	installSoundRecipe()
	started = true
	startToolJobs()
	startChatMessageQueue()
	startChatCompaction()
	startMemoryRecall()
	void configureVoiceListener().catch(() => console.error("Failed to configure voice listener"))
	void configureDefaultBreathing().catch((err: unknown) =>
		console.error("Failed to configure default breathing:", errorMessage(err)),
	)
	startClaraAutomationEventBridge()
	startPhoneContactRecovery()
	startPhoneNotificationRecovery()

	try {
		const settings = loadDeviceSettings()
		startActivityHeartbeat(settings.activityHeartbeatMs)
		reconcileMcpPool(settings.mcpServers ?? [])
	} catch (err) {
		console.error("Failed to load activity heartbeat settings:", errorMessage(err))
		startActivityHeartbeat()
	}
	startAutonomy()
	startInnerVoice()
	startAutomationScheduler()
	startAutomationEventDispatcher()
	startSoulUpdate()
	void ensurePlaybookQueueStarted().catch((err: unknown) =>
		console.error("Failed to start task queue:", errorMessage(err)),
	)
	registerMobileNotificationMirror()
	startPipeEdge()
}

/** All process-owned services are stopped here; integrations never exit the process. */
export async function stopBackgroundServices(): Promise<void> {
	const attempt = (stop: () => unknown): Promise<unknown> => {
		try {
			return Promise.resolve(stop())
		} catch (error) {
			return Promise.reject(error instanceof Error ? error : new Error(errorMessage(error)))
		}
	}
	// Invoke quiescence synchronously before aborting or awaiting active work.
	const quiescing = [
		stopPlaybookQueue,
		stopChatMessageQueue,
		stopChatCompaction,
		stopMemoryRecall,
		stopAutomationScheduler,
		stopAutomationEventDispatcher,
		stopClaraAutomationEventBridge,
		stopPhoneContactRecovery,
		stopPhoneNotificationRecovery,
		stopSoulUpdate,
		stopActivityHeartbeat,
		stopAutonomy,
		stopInnerVoice,
	].map(attempt)
	const workers = [
		stopChatRuns,
		stopToolJobs,
		shutdownVoiceListener,
		shutdownAudioPlayback,
		shutdownSoundPlayback,
		shutdownBreathing,
		() => lightingController.shutdown(),
		stopPipeEdge,
		shutdownHimalaya,
	].map(attempt)
	const results = await Promise.allSettled([...quiescing, ...workers])
	const integrations = await Promise.allSettled(
		[unregisterMobileNotificationMirror, shutdownPool, shutdownPlaybackMeter, shutdownInputMeter].map(attempt),
	)
	const errors = [...results, ...integrations].filter((result) => result.status === "rejected")
	if (errors.length)
		throw new AggregateError(
			errors.map((result): unknown => result.reason),
			"Core shutdown failed",
		)
}
