vi.mock("$lib/server/notifications/lifecycle", () => ({ startPushDelivery: vi.fn(), stopPushDelivery: vi.fn() }))
vi.mock("$lib/server/chat/follow-ups", () => ({ startFollowUps: vi.fn(), stopFollowUps: vi.fn() }))
vi.mock("$lib/server/inner-voice/service", () => ({ startInnerVoice: vi.fn(), stopInnerVoice: vi.fn() }))
import { beforeEach, expect, it, vi } from "vitest"
const mocks = vi.hoisted(() => ({
	stopQueue: vi.fn(),
	drainPlaybooks: vi.fn(),
	stopCompaction: vi.fn(),
	stopAutomationRuntime: vi.fn(),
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
	stopMobile: vi.fn(),
	stopMcp: vi.fn(),
	stopPlayback: vi.fn(),
	stopInput: vi.fn(),
}))
vi.mock("$lib/server/chat/message-queue", () => ({
	startChatMessageQueue: vi.fn(),
	stopChatMessageQueue: mocks.stopQueue,
}))
vi.mock("$lib/server/chat/compaction-service", () => ({
	startChatCompaction: vi.fn(),
	stopChatCompaction: mocks.stopCompaction,
}))
vi.mock("$lib/server/automations/runtime", () => ({
	startAutomationRuntime: vi.fn(),
	stopAutomationRuntime: mocks.stopAutomationRuntime,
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
vi.mock("$lib/server/integrations/mcp-pool", () => ({ reconcileMcpPool: vi.fn(), shutdownPool: mocks.stopMcp }))
vi.mock("$lib/server/integrations/playback-meter", () => ({ shutdownPlaybackMeter: mocks.stopPlayback }))
vi.mock("$lib/server/integrations/audio-output", () => ({ shutdownAudioPlayback: mocks.stopSpeech }))
vi.mock("$lib/server/integrations/sound-renderer", () => ({ shutdownSoundPlayback: mocks.stopSounds }))
vi.mock("$lib/server/integrations/input-meter", () => ({ shutdownInputMeter: mocks.stopInput }))
vi.mock("$lib/server/playbooks/queue-worker", () => ({ drainPlaybookQueue: mocks.drainPlaybooks }))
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
	mocks.stopMobile.mockRejectedValue(new Error("mobile failure"))
	const close = stopBackgroundServices(() => undefined)
	await vi.waitFor(() => expect(mocks.stopRuns).toHaveBeenCalledOnce())
	const assertion = expect(close).rejects.toThrow("Core shutdown failed")
	expect(mocks.stopMcp).not.toHaveBeenCalled()
	for (const mock of [mocks.stopQueue, mocks.stopAutomationRuntime, mocks.stopBridge, mocks.stopHeartbeat]) {
		expect(mock.mock.invocationCallOrder[0]).toBeLessThan(mocks.stopRuns.mock.invocationCallOrder[0])
	}
	drain()
	await assertion
	for (const mock of Object.values(mocks)) expect(mock).toHaveBeenCalledOnce()
})

it("retains integrations until the automation runtime finishes its active evaluation", async () => {
	let drain!: () => void
	mocks.stopAutomationRuntime.mockImplementation(
		() =>
			new Promise<void>((resolve) => {
				drain = resolve
			}),
	)
	let stopped = false
	const closing = stopBackgroundServices(() => undefined).then(() => {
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

it("keeps tool admission and integrations alive until accepted playbooks and their children finish", async () => {
	const accepted = Promise.withResolvers<void>()
	mocks.drainPlaybooks.mockReturnValue(accepted.promise)
	const drained = vi.fn()
	const closing = stopBackgroundServices(drained)
	await vi.waitFor(() => expect(mocks.drainPlaybooks).toHaveBeenCalledOnce())
	for (const mock of [mocks.stopQueue, mocks.stopAutomationRuntime, mocks.stopBridge, mocks.stopHeartbeat])
		expect(mock).toHaveBeenCalledOnce()
	for (const mock of [mocks.stopRuns, mocks.stopJobs, mocks.stopMcp, drained]) expect(mock).not.toHaveBeenCalled()
	accepted.resolve()
	await closing
	expect(drained).toHaveBeenCalledOnce()
	expect(drained.mock.invocationCallOrder[0]).toBeLessThan(mocks.stopJobs.mock.invocationCallOrder[0])
	expect(mocks.stopJobs.mock.invocationCallOrder[0]).toBeLessThan(mocks.stopMcp.mock.invocationCallOrder[0])
})
