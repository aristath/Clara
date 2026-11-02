import runtime from "../lib/server/core/runtime-config.ts"
import { startMediaCleanup, stopMediaCleanup } from "$lib/server/chat/media-deletion"
import { startMemoryConsolidation, stopMemoryConsolidation } from "$lib/server/memory/consolidation-service"
import { installInnerRecipes } from "$lib/server/inner-voice/instructions"
import { installSoundRecipe } from "$lib/server/shortcodes/sounds"
import { shutdownSoundPlayback } from "$lib/server/integrations/sound-renderer"
import { startMemoryRecall, stopMemoryRecall } from "$lib/server/memory/context"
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
import { startFollowUps, stopFollowUps } from "$lib/server/chat/follow-ups"
import { installFollowUpRecipe } from "$lib/server/shortcodes/follow-up"
import { startMobileAccess, stopMobileAccess } from "$lib/server/mobile"
import { loadDeviceSettings } from "$lib/server/core/settings"
import { startActivityHeartbeat, stopActivityHeartbeat } from "$lib/server/observability/activity"
import { startSoulUpdate, stopSoulUpdate } from "$lib/server/soul/update"

import { startAutomationScheduler, stopAutomationScheduler } from "$lib/server/automations/scheduler"
import { startCalendarSync, stopCalendarSync } from "$lib/server/calendar/sync"
import { startAutomationEventDispatcher, stopAutomationEventDispatcher } from "$lib/server/automations/dispatcher"
import { startClaraAutomationEventBridge, stopClaraAutomationEventBridge } from "$lib/server/automations/clara-events"
import { reconcileMcpPool, shutdownPool } from "$lib/server/integrations/mcp-pool"
import { configureVoiceListener, shutdownVoiceListener } from "$lib/server/audio/voice-listener"
import { configureDefaultBreathing, shutdownBreathing } from "$lib/server/integrations/breathing"

import { startChatMessageQueue, stopChatMessageQueue } from "$lib/server/chat/message-queue"
import { startToolJobs, stopToolJobs } from "$lib/server/tools/jobs/service"
import { ensurePlaybookQueueStarted, stopPlaybookQueue } from "$lib/server/playbooks/queue-worker"
import { startPlaybookCleanup, stopPlaybookCleanup } from "$lib/server/playbooks/cleanup"
import { startPushDelivery, stopPushDelivery } from "$lib/server/notifications/push"

let started = false

export function startBackgroundServices(corePort = runtime.server.port): void {
	if (started) return
	installInnerRecipes()
	installSoundRecipe()
	installFollowUpRecipe()
	started = true
	startPushDelivery()
	startToolJobs()
	startMediaCleanup()
	startChatMessageQueue()
	startChatCompaction()
	startMemoryRecall()
	startMemoryConsolidation()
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
	startInnerVoice()
	startFollowUps()
	startAutomationScheduler()
	startCalendarSync()
	startAutomationEventDispatcher()
	startSoulUpdate()
	void ensurePlaybookQueueStarted()
		.then(startPlaybookCleanup)
		.catch((err: unknown) => console.error("Failed to start task queue:", errorMessage(err)))
	startMobileAccess(corePort)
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
		stopPushDelivery,
		stopPlaybookCleanup,
		stopPlaybookQueue,
		stopChatMessageQueue,
		stopChatCompaction,
		stopMemoryRecall,
		stopMemoryConsolidation,
		stopAutomationScheduler,
		stopCalendarSync,
		stopAutomationEventDispatcher,
		stopClaraAutomationEventBridge,
		stopSoulUpdate,
		stopActivityHeartbeat,
		stopAutonomy,
		stopInnerVoice,
		stopFollowUps,
	].map(attempt)
	const workers = [
		stopChatRuns,
		stopToolJobs,
		stopMediaCleanup,
		shutdownVoiceListener,
		shutdownAudioPlayback,
		shutdownSoundPlayback,
		shutdownBreathing,
		() => lightingController.shutdown(),
		stopMobileAccess,
		shutdownHimalaya,
	].map(attempt)
	const results = await Promise.allSettled([...quiescing, ...workers])
	const integrations = await Promise.allSettled(
		[shutdownPool, shutdownPlaybackMeter, shutdownInputMeter].map(attempt),
	)
	const errors = [...results, ...integrations].filter((result) => result.status === "rejected")
	if (errors.length)
		throw new AggregateError(
			errors.map((result): unknown => result.reason),
			"Core shutdown failed",
		)
}
