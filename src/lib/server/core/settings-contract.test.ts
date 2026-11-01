import { expect, it } from "vitest"
import {
	defaultToolPermissions,
	defaultToolIntentGuard,
	normalizeAutonomySettings,
	resolveChatCompaction,
	DEFAULT_REASONING_LEVELS,
	DEFAULT_PRESENCE_CONTEXT_MESSAGES,
	DEFAULT_ACTIVITY_HEARTBEAT_MS,
} from "@clara/shared"
import { loadDeviceSettings } from "./settings"
it("keeps native server defaults aligned with the shared browser contracts", () => {
	const defaults = loadDeviceSettings()
	expect(defaults.toolPermissions).toEqual(defaultToolPermissions())
	expect(defaults.toolIntentGuard).toEqual(defaultToolIntentGuard())
	expect(defaults.autonomy).toEqual(normalizeAutonomySettings(undefined))
	expect(defaults.chatCompaction).toEqual(resolveChatCompaction())
	expect(defaults.reasoningLevels).toEqual([...DEFAULT_REASONING_LEVELS])
	expect(defaults.presenceContextMessages).toBe(DEFAULT_PRESENCE_CONTEXT_MESSAGES)
	expect(defaults.activityHeartbeatMs).toBe(DEFAULT_ACTIVITY_HEARTBEAT_MS)
})
it("matches shared phrase normalization at Unicode and UTF-16 boundaries", async () => {
	const { normalizeToolIntentGuard } = await import("@clara/shared")
	const { settingsCall } = await import("./settings-engine")
	const toolIntentGuard = {
		preTurnPhrases: ["A\ud800", "A\ud801", "a\ud800", "ΟΣ", "ος", "İ", "i\u0307", "a\uFEFF b", "a\u0085b"],
	}
	const value = settingsCall<{ toolIntentGuard: unknown }>("validate-device", {
		value: { llmBaseUrl: "", llmApiKey: "", defaultModel: "", mcpServers: [], toolIntentGuard },
	})
	expect(value.toolIntentGuard).toEqual(normalizeToolIntentGuard(toolIntentGuard))
})
