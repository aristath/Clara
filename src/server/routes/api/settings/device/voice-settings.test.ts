import { beforeEach, expect, it, vi } from "vitest"
const mocks = vi.hoisted(() => ({
	settings: {
		wakeWord: {
			enabled: true,
			phrase: "Clara",
			threshold: 0.1,
			sessionId: "11111111-2222-3333-4444-555555555555",
			userId: "owner",
			mode: "always-on",
		},
	},
	save: vi.fn(),
	configure: vi.fn(),
}))
vi.mock("$lib/server/core/settings", () => ({
	loadDeviceSettings: () => mocks.settings,
	saveDeviceSettings: mocks.save,
}))
vi.mock("$lib/server/audio/voice-listener", () => ({ configureVoiceListener: mocks.configure }))
vi.mock("$lib/server/observability/activity", () => ({ configureActivityHeartbeat: vi.fn() }))
vi.mock("$lib/server/autonomy/service", () => ({ reloadAutonomyTimers: vi.fn() }))
vi.mock("$lib/server/integrations/mcp-pool", () => ({ reconcileMcpPool: vi.fn() }))
vi.mock("$lib/server/integrations/breathing", () => ({
	configureDefaultBreathing: vi.fn().mockResolvedValue(undefined),
}))
vi.mock("$lib/server/integrations/audio-output", () => ({ applySpeechVolume: vi.fn().mockResolvedValue(undefined) }))
import { POST } from "./route"
beforeEach(() => {
	vi.clearAllMocks()
})
it("device tuning preserves the live chat owner, destination and mode even when an old settings draft contains a different selection", async () => {
	await POST({
		request: new Request("http://test/api/settings/device", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				llmBaseUrl: "http://localhost",
				llmApiKey: "local",
				defaultModel: "model",
				mcpServers: [],
				wakeWord: { enabled: false, sessionId: "", phrase: "Hey Clara", threshold: 0.2 },
			}),
		}),
	} as Parameters<typeof POST>[0])
	expect(mocks.save).toHaveBeenCalledWith(
		expect.objectContaining({
			wakeWord: {
				enabled: true,
				phrase: "Hey Clara",
				threshold: 0.2,
				sessionId: "11111111-2222-3333-4444-555555555555",
				userId: "owner",
				mode: "always-on",
			},
		}),
	)
	expect(mocks.configure).toHaveBeenCalledOnce()
})
