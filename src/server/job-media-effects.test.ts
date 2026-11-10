import { randomUUID } from "node:crypto"
import { afterEach, expect, it, vi } from "vitest"
import { MediaPublishedError } from "$lib/server/chat/media-records"
import { decodeGoValues } from "$lib/server/core/go-values"
import { jobProviderEffect } from "./native-physical-test-support"

const physical = vi.hoisted(() => ({ stitch: vi.fn(), frame: vi.fn(), get: vi.fn(), update: vi.fn(), edit: vi.fn() }))
vi.mock("$lib/server/chat/video-frames", () => ({ stitchVideos: physical.stitch, extractVideoFrame: physical.frame }))
vi.mock("$lib/server/integrations/breathing-presets", () => ({
	getBreathingMediaFile: physical.get,
	updateBreathingMedia: physical.update,
	editBreathingPresets: physical.edit,
}))
const retained: { id: string; receipt: unknown }[] = []
afterEach(async () => {
	for (const { id, receipt } of retained.splice(0)) await jobProviderEffect({ command: "ack", id, receipt })
	vi.resetAllMocks()
})
async function begin(effect: Record<string, unknown>) {
	const request = {
		command: "start",
		id: randomUUID(),
		input: {
			operation: "tool-effect",
			job: { id: "original-job", callId: "original-call", owner: { userId: "user-1", runId: "original-run" } },
			effect,
		},
	}
	await jobProviderEffect(request)
	return {
		request,
		async outcome() {
			let reply!: Record<string, unknown>
			await vi.waitFor(async () => {
				reply = decodeGoValues(await jobProviderEffect({ command: "status", id: request.id }))
				expect(reply.status).toBe("done")
			})
			retained.push({ id: request.id, receipt: reply.receipt })
			return reply
		},
	}
}

it.each(["stitch-videos", "extract-frame"])(
	"passes %s to its original physical wrapper and retains its raw outcome",
	async (op) => {
		const wrapper = op === "stitch-videos" ? physical.stitch : physical.frame
		const raw =
			op === "stitch-videos"
				? { asset_id: "original-movie", duration_seconds: 3, width: 1024, height: 512 }
				: "original-frame"
		let finish!: () => void
		wrapper.mockImplementation(
			() =>
				new Promise((resolve) => {
					finish = () => resolve(raw)
				}),
		)
		const request =
			op === "stitch-videos"
				? { op, ids: ["second", "first"], includeAudio: false, filename: "Literal α.mp4" }
				: { op, id: "original-video", frame: "middle" }
		const call = await begin({ kind: "media-process", request })
		await vi.waitFor(() => expect(wrapper).toHaveBeenCalledOnce())
		const signal = wrapper.mock.calls[0].at(-1) as AbortSignal
		if (op === "stitch-videos")
			expect(wrapper).toHaveBeenCalledExactlyOnceWith(request.ids, false, "Literal α.mp4", signal)
		else expect(wrapper).toHaveBeenCalledExactlyOnceWith("original-video", "middle", signal)
		await jobProviderEffect({ command: "cancel", id: call.request.id })
		await vi.waitFor(() => expect(signal.aborted).toBe(true))
		finish()
		const reply = await call.outcome()
		expect(reply.value).toEqual(raw)
		expect(decodeGoValues(await jobProviderEffect(call.request))).toEqual(reply)
		expect(wrapper).toHaveBeenCalledOnce()
	},
)

it.each([false, true])("keeps preset update in the existing edit owner, present=%s", async (present) => {
	let locked = false
	physical.edit.mockImplementation(async (work: () => Promise<unknown>) => {
		locked = true
		try {
			return await work()
		} finally {
			locked = false
		}
	})
	const raw = { filename: "original.wav", displayName: "New label", sizeBytes: 42, createdAt: 123 }
	physical.get.mockImplementation(() => {
		expect(locked).toBe(true)
		return Promise.resolve(present ? raw : null)
	})
	physical.update.mockImplementation(() => {
		expect(locked).toBe(true)
		return Promise.resolve()
	})
	const patch = { description: "Literal description", tags: ["original"], people: [] }
	const call = await begin({ kind: "media-preset-update", id: "original.wav", patch })
	const reply = await call.outcome()
	expect(reply.value).toEqual(present ? raw : null)
	expect(physical.edit).toHaveBeenCalledOnce()
	expect(physical.get).toHaveBeenCalledTimes(present ? 2 : 1)
	if (present) expect(physical.update).toHaveBeenCalledExactlyOnceWith("original.wav", patch)
	else expect(physical.update).not.toHaveBeenCalled()
	expect(decodeGoValues(await jobProviderEffect(call.request))).toEqual(reply)
	expect(physical.edit).toHaveBeenCalledOnce()
})

it.each([true, false, undefined])("retains the concrete publication state on codec failure: %s", async (published) => {
	const cause = Object.assign(new Error("Original publication failure"), published === undefined ? {} : { published })
	const error = new MediaPublishedError(cause)
	physical.frame.mockRejectedValue(error)
	const call = await begin({
		kind: "media-process",
		request: { op: "extract-frame", id: "original", frame: "first" },
	})
	const reply = await call.outcome()
	expect((reply.failure as { message: string }).message).toBe(error.message)
	expect(Object.hasOwn(reply.failure as object, "published")).toBe(published !== undefined)
	if (published !== undefined) expect((reply.failure as { published: boolean }).published).toBe(published)
	expect(decodeGoValues(await jobProviderEffect(call.request))).toEqual(reply)
	expect(physical.frame).toHaveBeenCalledOnce()
})
