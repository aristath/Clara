import { randomUUID } from "node:crypto"
import { afterEach, expect, it, vi } from "vitest"
import { acknowledgeNativeTool, invokeNativeTool, stopToolJobs } from "$lib/server/tools/jobs/service"
import { settingsMutation } from "$lib/server/core/settings-engine"
import type { DeviceSettings } from "$lib/types/settings"
import type { ToolResult } from "$lib/server/tools/types"
import { restartTestCoreOwner } from "./test-core-owner"

const physical = vi.hoisted(() => ({ prepare: vi.fn(), play: vi.fn() }))
vi.mock("$lib/server/integrations/tts", () => ({ prepareSpeech: physical.prepare }))
vi.mock("$lib/server/integrations/speech-replay", () => ({ playSpeech: physical.play }))
afterEach(async () => {
	await stopToolJobs()
	vi.resetAllMocks()
})

it("runs each native speech passage once and replays the complete batch after Core loss", async () => {
	const previous = await settingsMutation<DeviceSettings>("load-device")
	try {
		await settingsMutation("save-device", { value: { ...previous, audioAutoPlay: true } })
		physical.prepare.mockImplementation((input: { input: string }) =>
			Promise.resolve({ ...input, mode: "custom", language: "English", voice: "Clara" }),
		)
		physical.play.mockResolvedValue({ played_ms: 900 })
		const request = {
			name: "generate_speech",
			args: { text: ["First original passage", "Second original passage"] },
			callId: randomUUID(),
			owner: { userId: "user-1", runId: randomUUID(), profile: "playbooks" as const, workspace: "/tmp" },
			resources: [],
			dependencies: [],
			toolContext: { sessionId: "embedded-batch" },
		}
		const result = (await invokeNativeTool(request)) as ToolResult
		expect(result.ok, result.text).toBe(true)
		expect(result.attachments).toHaveLength(2)
		expect(physical.prepare.mock.calls.map(([input]) => (input as { input: string }).input)).toEqual([
			"First original passage",
			"Second original passage",
		])
		expect(physical.play).toHaveBeenCalledTimes(2)
		await restartTestCoreOwner()
		expect(await invokeNativeTool(request)).toEqual(result)
		expect(physical.prepare).toHaveBeenCalledTimes(2)
		expect(physical.play).toHaveBeenCalledTimes(2)
		await acknowledgeNativeTool(request)
	} finally {
		await settingsMutation("save-device", { value: previous })
	}
})
