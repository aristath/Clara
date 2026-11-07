import type { DeviceSettings } from "$lib/types/settings"
import type { SettingsChange } from "$lib/server/core/settings"
import { configureActivityHeartbeat } from "$lib/server/observability/activity"
import { reloadAutonomyTimers } from "$lib/server/autonomy/service"
import { reconcileMcpPool } from "$lib/server/integrations/mcp-pool"
import { configureVoiceListener } from "$lib/server/audio/voice-listener"
import { applyBreathingVolume } from "$lib/server/integrations/breathing-output"
import { applySpeechVolume } from "$lib/server/integrations/audio-output"
import { configureDefaultBreathing } from "$lib/server/integrations/breathing"
import { getDefaultBreathingPreset } from "$lib/server/integrations/sound-breathing"
import { domainObservations } from "$lib/server/core/domain-client"

// These effects stay with the existing execution/resource owner. Persistence and
// ordering belong to Go; callbacks run only after its record lock is released.
export const domainEffects = {
	async automationContext() {
		const { getAutomationStore } = await import("$lib/server/automations/store")
		return getAutomationStore().files.runtimeContext()
	},
	async agendaChanged(args?: { automationOnly?: unknown }) {
		if (args?.automationOnly === true) {
			const { requestAutomationScheduleRefresh } = await import("$lib/server/automations/reschedule-signal")
			requestAutomationScheduleRefresh()
			return null
		}
		const { notifyEventChange } = await import("$lib/server/events/store")
		notifyEventChange()
		return null
	},
	async calendarSyncStatus() {
		return (await import("$lib/server/calendar/sync")).calendarSyncStatus()
	},
	async runCalendarSync() {
		return (await import("$lib/server/calendar/sync")).runCalendarSync()
	},
	domainObservations(args?: unknown) {
		const state = args as Parameters<typeof domainObservations>[0]
		const pending = state?.pending
		if (pending?.domain === "execution-host" && pending.command === "result") {
			const previous = domainObservations().active.find((call) => call.callId === pending.callId)
			// Retain a Go-authored reply only for a still-waiting caller. A late
			// publisher cannot resurrect a finished request or replace its receipt.
			if (!previous || previous.command === "result") return domainObservations()
		}
		return domainObservations(state)
	},
	async settingsDeviceApplied(args: unknown): Promise<null> {
		const { previous, saved } = args as SettingsChange<DeviceSettings>
		if (saved.breathingVolume !== previous.breathingVolume) applyBreathingVolume(saved.breathingVolume ?? 0.25)
		await applySpeechVolume().catch((error: unknown) =>
			console.error("Failed to update active speech volume:", error),
		)
		await configureDefaultBreathing().catch((error: unknown) =>
			console.error("Failed to apply default breathing:", error),
		)
		await configureVoiceListener()
		reconcileMcpPool(saved.mcpServers ?? [])
		configureActivityHeartbeat(saved.activityHeartbeatMs)
		await reloadAutonomyTimers()
		return null
	},
	async validateBreathingPreset(args: unknown): Promise<null> {
		await getDefaultBreathingPreset((args as { id: string }).id)
		return null
	},
	async settingsUserApplied(args: unknown): Promise<null> {
		await configureDefaultBreathing((args as { force: boolean }).force).catch((error: unknown) =>
			console.error("Failed to apply default breathing:", error),
		)
		return null
	},
}
