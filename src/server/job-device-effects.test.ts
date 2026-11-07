import { randomUUID } from "node:crypto"
import { afterEach, expect, it, vi } from "vitest"
import { decodeGoValues } from "$lib/server/core/go-values"
import { RuntimeShutdownError } from "$lib/server/core/shutdown"
import { manualPlaybookEffect } from "./tool-playbook-effect"
import { jobProviderEffect } from "./job-effects"
import type { ToolJob } from "$lib/server/tools/jobs/model"

const physical = vi.hoisted(() => ({
	audio: vi.fn(),
	capture: vi.fn(),
	speech: vi.fn(),
	display: vi.fn(),
	start: vi.fn(),
	cancel: vi.fn(),
	read: vi.fn(),
}))
vi.mock("$lib/server/audio/engine", () => ({ audioRequest: physical.audio }))
vi.mock("$lib/server/audio/capture", () => ({ captureAudio: physical.capture }))
vi.mock("$lib/server/integrations/speech-replay", () => ({ playSpeech: physical.speech }))
vi.mock("$lib/server/display/client", () => ({ playSpeechOnDisplay: physical.display }))
vi.mock("$lib/server/playbooks/manual-runs", () => ({
	startManualPlaybookRun: physical.start,
	cancelManualPlaybookRun: physical.cancel,
}))
vi.mock("$lib/server/playbooks/read-run", () => ({ readPlaybookRun: physical.read }))

const job = { id: "accepted-job", callId: "original-call", owner: { userId: "user-1", runId: "original-run" } } as ToolJob
const retained: { id: string; receipt: unknown }[] = []
afterEach(async () => {
	for (const { id, receipt } of retained.splice(0)) await jobProviderEffect({ command: "ack", id, receipt })
	vi.resetAllMocks()
})

it.each(["audio-request", "audio-capture", "speech-playback", "display-speech", "playbook-read"])(
	"retains the raw %s result across cancellation without repeating the call",
	async (kind) => {
		const wrapper = {
			"audio-request": physical.audio,
			"audio-capture": physical.capture,
			"speech-playback": physical.speech,
			"display-speech": physical.display,
			"playbook-read": physical.read,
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
		if (kind === "playbook-read") expect(args).toEqual(["existing-run", 8, signal])
		await jobProviderEffect({ command: "cancel", id: input.id })
		expect(signal.aborted).toBe(true)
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

it.each(["user", "shutdown"])("manual playbook preserves %s cancellation semantics and raw output", async (reason) => {
	const controller = new AbortController()
	const raw = { run: { id: "accepted-job", status: "succeeded" }, output: { output: "Original" }, waitedMs: 123 }
	physical.start.mockResolvedValue({ playbookRunId: job.id })
	let finish!: () => void
	physical.read.mockImplementation(
		() =>
			new Promise((resolve) => {
				finish = () => resolve(raw)
			}),
	)
	const pending = manualPlaybookEffect(
		{ playbookId: "original", inputs: { prompt: "Literal" }, reasoning_effort: "high" },
		job,
		controller.signal,
	)
	await vi.waitFor(() => expect(physical.read).toHaveBeenCalledOnce())
	expect(physical.start).toHaveBeenCalledExactlyOnceWith({
		playbookId: "original",
		runId: job.id,
		triggeringUserId: "user-1",
		body: { inputs: { prompt: "Literal" }, reasoning_effort: "high" },
	})
	expect(physical.read).toHaveBeenCalledExactlyOnceWith(job.id, Infinity, controller.signal)
	controller.abort(reason === "shutdown" ? new RuntimeShutdownError() : new Error("User cancelled"))
	if (reason === "user") expect(physical.cancel).toHaveBeenCalledExactlyOnceWith("original", job.id)
	else expect(physical.cancel).not.toHaveBeenCalled()
	finish()
	expect(await pending).toEqual(raw)
	controller.abort()
	expect(physical.cancel).toHaveBeenCalledTimes(reason === "user" ? 1 : 0)
})
