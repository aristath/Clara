import { randomUUID } from "node:crypto"
import { afterEach, expect, it, vi } from "vitest"
import { jobProviderEffect } from "./native-physical-test-support"
import { decodeGoValues } from "$lib/server/core/go-values"

const physical = vi.hoisted(() => ({ catalog: vi.fn(), wait: vi.fn(), play: vi.fn(), stop: vi.fn() }))
vi.mock("$lib/server/integrations/sound-library", () => ({ availableSounds: physical.catalog }))
vi.mock("$lib/server/integrations/sound-renderer", () => ({
	playSoundSequence: physical.play,
	stopSoundPlayback: physical.stop,
}))
vi.mock("$lib/server/integrations/breathing", () => ({ waitForResponseSoundLoop: physical.wait }))
const retained: { id: string; receipt: unknown }[] = []
afterEach(async () => {
	for (const { id, receipt } of retained.splice(0)) await jobProviderEffect({ command: "ack", id, receipt })
	vi.resetAllMocks()
})

function request(effect: Record<string, unknown>) {
	return {
		command: "start",
		id: randomUUID(),
		input: {
			operation: "tool-effect",
			job: { id: "sound-job", callId: "sound-call", owner: { userId: "user-1", runId: "sound-run" } },
			effect: { kind: "sound", ...effect },
		},
	}
}
async function completed(id: string) {
	let reply!: Record<string, unknown>
	await vi.waitFor(async () => {
		reply = decodeGoValues(await jobProviderEffect({ command: "status", id }))
		expect(reply.status).toBe("done")
	})
	retained.push({ id, receipt: reply.receipt })
	return reply
}

it.each(["catalog", "stop"] as const)(
	"retains the raw %s reply without repeating the physical operation",
	async (method) => {
		const raw = method === "catalog" ? { sounds: [{ name: "original" }], presets: [] } : undefined
		physical[method].mockResolvedValue(raw)
		const input = request({ method })
		await jobProviderEffect(input)
		const reply = await completed(input.id)
		expect(reply.value).toEqual(raw ?? null)
		expect(physical[method]).toHaveBeenCalledExactlyOnceWith()
		expect(decodeGoValues(await jobProviderEffect(input))).toEqual(reply)
		expect(physical[method]).toHaveBeenCalledOnce()
	},
)

it.each([false, true])(
	"waits for the response loop before playing and retains the actual looping=%s outcome",
	async (looping) => {
		let resume!: () => void
		physical.wait.mockImplementation(
			() =>
				new Promise<void>((resolve) => {
					resume = resolve
				}),
		)
		const raw = looping ? { looping: true, name: "warm", durationSeconds: 120 } : { durationSeconds: 2, steps: [] }
		let finish!: () => void
		physical.play.mockImplementation(
			() =>
				new Promise((resolve) => {
					finish = () => resolve(raw)
				}),
		)
		const input = request({ method: "play", sequence: "warm", duration: "2m", messageId: 17 })
		await jobProviderEffect(input)
		await vi.waitFor(() => expect(physical.wait).toHaveBeenCalledOnce())
		const signal = physical.wait.mock.calls[0][1] as AbortSignal
		expect(physical.wait).toHaveBeenCalledExactlyOnceWith(17, signal)
		expect(physical.play).not.toHaveBeenCalled()
		resume()
		await vi.waitFor(() => expect(physical.play).toHaveBeenCalledOnce())
		expect(physical.play).toHaveBeenCalledExactlyOnceWith("warm", signal, { duration: "2m", messageId: 17 })
		await jobProviderEffect({ command: "cancel", id: input.id })
		await vi.waitFor(() => expect(signal.aborted).toBe(true))
		finish()
		const reply = await completed(input.id)
		expect(reply.value).toEqual(raw ?? null)
		expect(decodeGoValues(await jobProviderEffect(input))).toEqual(reply)
		expect(physical.wait).toHaveBeenCalledOnce()
		expect(physical.play).toHaveBeenCalledOnce()
	},
)

it("retains a response-loop failure without starting playback or retrying the wait", async () => {
	physical.wait.mockRejectedValue(new Error("Original response-loop failure"))
	const input = request({ method: "play", sequence: "warm" })
	await jobProviderEffect(input)
	const reply = await completed(input.id)
	expect(reply.failure).toMatchObject({ message: "Original response-loop failure" })
	expect(physical.play).not.toHaveBeenCalled()
	expect(decodeGoValues(await jobProviderEffect(input))).toEqual(reply)
	expect(physical.wait).toHaveBeenCalledOnce()
})
