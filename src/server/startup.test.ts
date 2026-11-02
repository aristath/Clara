vi.mock("$lib/server/inner-voice/instructions", () => ({ installInnerRecipes: vi.fn() }))
vi.mock("$lib/server/notifications/push", () => ({ startPushDelivery: vi.fn(), stopPushDelivery: vi.fn() }))
vi.mock("$lib/server/shortcodes/follow-up", () => ({ installFollowUpRecipe: vi.fn() }))
vi.mock("$lib/server/chat/follow-ups", () => ({ startFollowUps: vi.fn(), stopFollowUps: vi.fn() }))
vi.mock("$lib/server/inner-voice/service", () => ({ startInnerVoice: vi.fn(), stopInnerVoice: vi.fn() }))
import { beforeEach, expect, it, vi } from "vitest"
const mocks = vi.hoisted(() => ({
	stopQueue: vi.fn(),
	stopMemoryConsolidation: vi.fn(),
	stopCompaction: vi.fn(),
	stopPlaybooks: vi.fn(),
	stopScheduler: vi.fn(),
	stopDispatcher: vi.fn(),
	stopBridge: vi.fn(),
	stopSoul: vi.fn(),
	stopHeartbeat: vi.fn(),
	stopAutonomy: vi.fn(),
	stopRuns: vi.fn(),
	stopJobs: vi.fn(),
	stopVoice: vi.fn(),
	stopSpeech: vi.fn(),
	stopSounds: vi.fn(),
	stopBreathing: vi.fn(),
	stopLighting: vi.fn(),
	stopMobile: vi.fn(),
	stopMail: vi.fn(),
	stopMcp: vi.fn(),
	stopPlayback: vi.fn(),
	stopInput: vi.fn(),
}))
vi.mock("$lib/server/memory/consolidation-service", () => ({
	startMemoryConsolidation: vi.fn(),
	stopMemoryConsolidation: mocks.stopMemoryConsolidation,
}))
vi.mock("$lib/server/chat/message-queue", () => ({
	startChatMessageQueue: vi.fn(),
	stopChatMessageQueue: mocks.stopQueue,
}))
vi.mock("$lib/server/chat/compaction-service", () => ({
	startChatCompaction: vi.fn(),
	stopChatCompaction: mocks.stopCompaction,
}))
vi.mock("$lib/server/playbooks/queue-worker", () => ({
	ensurePlaybookQueueStarted: vi.fn(),
	stopPlaybookQueue: mocks.stopPlaybooks,
}))
vi.mock("$lib/server/automations/scheduler", () => ({
	startAutomationScheduler: vi.fn(),
	stopAutomationScheduler: mocks.stopScheduler,
}))
vi.mock("$lib/server/automations/dispatcher", () => ({
	startAutomationEventDispatcher: vi.fn(),
	stopAutomationEventDispatcher: mocks.stopDispatcher,
}))
vi.mock("$lib/server/automations/clara-events", () => ({
	startClaraAutomationEventBridge: vi.fn(),
	stopClaraAutomationEventBridge: mocks.stopBridge,
}))
vi.mock("$lib/server/soul/update", () => ({ startSoulUpdate: vi.fn(), stopSoulUpdate: mocks.stopSoul }))
vi.mock("$lib/server/observability/activity", () => ({
	startActivityHeartbeat: vi.fn(),
	stopActivityHeartbeat: mocks.stopHeartbeat,
}))
vi.mock("$lib/server/autonomy/service", () => ({ startAutonomy: vi.fn(), stopAutonomy: mocks.stopAutonomy }))
vi.mock("$lib/server/chat/run-state", () => ({ stopChatRuns: mocks.stopRuns }))
vi.mock("$lib/server/tools/jobs/service", () => ({ startToolJobs: vi.fn(), stopToolJobs: mocks.stopJobs }))
vi.mock("$lib/server/audio/voice-listener", () => ({
	configureVoiceListener: vi.fn(),
	shutdownVoiceListener: mocks.stopVoice,
}))
vi.mock("$lib/server/integrations/breathing", () => ({
	configureDefaultBreathing: vi.fn(),
	shutdownBreathing: mocks.stopBreathing,
}))
vi.mock("$lib/server/mobile", () => ({ startMobileAccess: vi.fn(), stopMobileAccess: mocks.stopMobile }))
vi.mock("$lib/server/integrations/himalaya", () => ({ shutdownHimalaya: mocks.stopMail }))
vi.mock("$lib/server/integrations/mcp-pool", () => ({ reconcileMcpPool: vi.fn(), shutdownPool: mocks.stopMcp }))
vi.mock("$lib/server/integrations/playback-meter", () => ({ shutdownPlaybackMeter: mocks.stopPlayback }))
vi.mock("$lib/server/integrations/audio-output", () => ({ shutdownAudioPlayback: mocks.stopSpeech }))
vi.mock("$lib/server/integrations/sound-renderer", () => ({ shutdownSoundPlayback: mocks.stopSounds }))
vi.mock("$lib/server/lighting/controller", () => ({ lightingController: { shutdown: mocks.stopLighting } }))
vi.mock("$lib/server/integrations/input-meter", () => ({ shutdownInputMeter: mocks.stopInput }))
import { stopBackgroundServices } from "./startup"
beforeEach(() => {
	for (const mock of Object.values(mocks)) mock.mockReset()
})

it("quiesces admission and timers before work, retains MCP until work drains, and attempts every cleanup", async () => {
	let drain!: () => void
	mocks.stopRuns.mockImplementation(
		() =>
			new Promise<void>((resolve) => {
				drain = resolve
			}),
	)
	mocks.stopMail.mockRejectedValue(new Error("mail failure"))
	const close = stopBackgroundServices()
	const assertion = expect(close).rejects.toThrow("Core shutdown failed")
	expect(mocks.stopMcp).not.toHaveBeenCalled()
	for (const mock of [
		mocks.stopPlaybooks,
		mocks.stopQueue,
		mocks.stopMemoryConsolidation,
		mocks.stopScheduler,
		mocks.stopDispatcher,
		mocks.stopBridge,
		mocks.stopHeartbeat,
	]) {
		expect(mock.mock.invocationCallOrder[0]).toBeLessThan(mocks.stopRuns.mock.invocationCallOrder[0])
	}
	drain()
	await assertion
	for (const mock of Object.values(mocks)) expect(mock).toHaveBeenCalledOnce()
})

it("retains integrations until the automation dispatcher finishes its active evaluation", async () => {
	let drain!: () => void
	mocks.stopDispatcher.mockImplementation(
		() =>
			new Promise<void>((resolve) => {
				drain = resolve
			}),
	)
	let stopped = false
	const closing = stopBackgroundServices().then(() => {
		stopped = true
	})
	await Promise.resolve()
	expect(stopped).toBe(false)
	expect(mocks.stopMcp).not.toHaveBeenCalled()
	drain()
	await closing
	expect(stopped).toBe(true)
	expect(mocks.stopMcp).toHaveBeenCalledOnce()
})
