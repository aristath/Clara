import type { DeviceSettings } from "$lib/types/settings"
import type { SettingsChange } from "$lib/server/core/settings"
import { configureActivityHeartbeat } from "$lib/server/observability/activity"
import { reconcileMcpPool } from "$lib/server/integrations/mcp-pool"

// These effects stay with the existing execution/resource owner. Persistence and
// ordering belong to Go; callbacks run only after its record lock is released.
export const domainEffects = {
	settingsDeviceApplied(args: unknown): null {
		const { saved } = args as SettingsChange<DeviceSettings>
		reconcileMcpPool(saved.mcpServers ?? [])
		configureActivityHeartbeat(saved.activityHeartbeatMs)
		return null
	},
}
