import { randomUUID } from "node:crypto"
import { afterEach, expect, it, vi } from "vitest"
import { decodeGoValues } from "$lib/server/core/go-values"
import { jobProviderEffect } from "./native-physical-test-support"
import type { ToolJob } from "$lib/server/tools/jobs/model"

const physical = vi.hoisted(() => ({
	audio: vi.fn(),
	capture: vi.fn(),
	speech: vi.fn(),
	display: vi.fn(),
}))
vi.mock("$lib/server/audio/engine", () => ({ audioRequest: physical.audio }))
vi.mock("$lib/server/audio/capture", () => ({ captureAudio: physical.capture }))
vi.mock("$lib/server/integrations/speech-replay", () => ({ playSpeech: physical.speech }))
vi.mock("$lib/server/display/client", () => ({ playSpeechOnDisplay: physical.display }))
const job = { id: "accepted-job", callId: "original-call", owner: { userId: "user-1", runId: "original-run" } } as ToolJob
const retained: { id: string; receipt: unknown }[] = []
afterEach(async () => {
	for (const { id, receipt } of retained.splice(0)) await jobProviderEffect({ command: "ack", id, receipt })
	vi.resetAllMocks()
})

it.each(["audio-request", "audio-capture", "speech-playback", "display-speech"])(
	"retains the raw %s result across cancellation without repeating the call",
	async (kind) => {
		const wrapper = {
			"audio-request": physical.audio,
			"audio-capture": physical.capture,
			"speech-playback": physical.speech,
			"display-speech": physical.display,
		}[kind]!
		const raw = { accepted: "original raw result", metadata: { literal: "α" } }
		let finish!: () => void
		wrapper.mockImplementation(
			() =>
				new Promise((resolve) => {
					finish = () => resolve(raw)
				}),
		)
		const request = { op: "speech-reference-wav", path: "original.wav" }
		const speech = { text: "Original", voice: "configured" }
		const controls = { temperature: 0.7 }
		const options = { language: "el" }
		const effect = { kind, request, seconds: 12, options, speech, controls, runId: "existing-run", waitSeconds: 8 }
		const input = { command: "start", id: randomUUID(), input: { operation: "tool-effect", job, effect } }
		await jobProviderEffect(input)
		await vi.waitFor(() => expect(wrapper).toHaveBeenCalledOnce())
		const args = wrapper.mock.calls[0]
		const signal = args.find((value) => value instanceof AbortSignal)!
		expect(signal).toBeInstanceOf(AbortSignal)
		if (kind === "audio-request") expect(args).toEqual([request.op, { path: request.path }, signal])
		if (kind === "audio-capture") expect(args).toEqual([12, undefined, signal, options])
		if (kind === "speech-playback" || kind === "display-speech") expect(args).toEqual([speech, signal, controls])
		await jobProviderEffect({ command: "cancel", id: input.id })
		await vi.waitFor(() => expect(signal.aborted).toBe(true))
		finish()
		let reply!: Record<string, unknown>
		await vi.waitFor(async () => {
			reply = decodeGoValues(await jobProviderEffect({ command: "status", id: input.id }))
			expect(reply.status).toBe("done")
		})
		retained.push({ id: input.id, receipt: reply.receipt })
		expect(reply.value).toEqual(raw)
		expect(decodeGoValues(await jobProviderEffect(input))).toEqual(reply)
		expect(wrapper).toHaveBeenCalledOnce()
	},
)
