// @vitest-environment jsdom
import { act } from "react"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import type { ToolCallPart } from "@clara/shared"
import { renderUi, type RenderResult } from "@/test/render"
import { ShortcodePart } from "./ShortcodePart"
import { sfxSource } from "./SfxPart"
const mocks = vi.hoisted(() => ({ play: vi.fn(), stop: vi.fn(), breathing: vi.fn() }))
vi.mock("../../../client", () => ({
	clara: { audio: { playSounds: mocks.play, stopSounds: mocks.stop, breathing: mocks.breathing } },
}))
const call: ToolCallPart = {
	type: "tool_call",
	id: "sound",
	name: "play_sfx",
	args: { sequence: "laugh-short pause-500ms laugh-short", duration: "20s" },
	shortcode: {
		name: "sfx",
		revision: "saved",
		raw: '<sfx duration="20s">laugh-short pause-500ms laugh-short</sfx>',
		notes: [],
	},
}
let view: RenderResult | undefined
async function render(callValue = call) {
	view = await renderUi(
		<ShortcodePart
			call={callValue}
			parts={[
				callValue,
				{
					type: "tool_result",
					id: callValue.id,
					name: "play_sfx",
					result: "Sound performance finished.",
					shortcode: { name: "sfx", callId: callValue.id, status: "completed" },
				},
			]}
		/>,
	)
	return view
}
beforeEach(() => {
	vi.clearAllMocks()
	mocks.play.mockResolvedValue({ ok: true })
	mocks.stop.mockResolvedValue({ ok: true })
	mocks.breathing.mockResolvedValue({ status: { playing: false } })
})
afterEach(() => {
	view?.unmount()
	view = undefined
	vi.useRealTimers()
})
function button(prefix: string) {
	return view!.container.querySelector<HTMLButtonElement>(`button[aria-label^="${prefix}"]`)!
}
async function click(button: HTMLButtonElement) {
	await act(async () => {
		button.click()
		await Promise.resolve()
	})
}
it("renders a single glyph without replaying history and sends saved arguments", async () => {
	await render()
	expect(button("Replay").className).toBe("sfx-play-button")
	expect(mocks.play).not.toHaveBeenCalled()
	expect(view!.container.querySelector("pre")).toBeNull()
	expect(view!.container.querySelectorAll("button")).toHaveLength(1)
	expect(button("Replay").querySelector('[aria-hidden="true"]')?.textContent).toBe("▶")
	expect(button("Replay").querySelector("svg")).toBeNull()
	expect(button("Replay").title).toContain("laugh-short pause-500ms laugh-short")

	await click(button("Replay"))
	expect(mocks.play.mock.calls[0].slice(0, 2)).toEqual(["laugh-short pause-500ms laugh-short", undefined])
	const options = mocks.play.mock.calls[0][2] as { duration: string; playbackId: string; signal: AbortSignal }
	expect(options.duration).toBe("20s")
	expect(options.playbackId).toMatch(/^sfx-[a-z0-9-]+$/)
	expect(options.signal).toBeInstanceOf(AbortSignal)
	expect(view!.container.querySelector('[aria-label="Original sound receipt"]')?.textContent).toBe("<sfx> ✓")
	expect(button("Replay")).toBeTruthy()
})
it("supports historical JSON arguments and leaves other inline actions alone", () => {
	expect(sfxSource({ ...call, args: JSON.stringify(call.args) })).toEqual(call.args)
	expect(sfxSource({ ...call, name: "run_playbook" })).toBeNull()
	expect(sfxSource({ ...call, args: "broken JSON" })).toBeNull()
})
it("stops an in-flight replay by its own ID", async () => {
	mocks.play.mockImplementation(
		(_sequence: string, _catalog: unknown, options: { signal: AbortSignal }) =>
			new Promise((_resolve, reject) =>
				options.signal.addEventListener("abort", () => reject(new Error("Cancelled")), { once: true }),
			),
	)
	await render()
	await click(button("Replay"))
	const id: unknown = (mocks.play.mock.calls[0][2] as { playbackId: string }).playbackId
	await click(button("Stop"))
	expect(mocks.stop).toHaveBeenCalledWith(id)
	expect(view!.container.querySelector('[role="alert"]')).toBeNull()
	expect(button("Replay")).toBeTruthy()
})
it("tracks a loop until expiry or replacement without stopping the replacement", async () => {
	vi.useFakeTimers()
	let id = ""
	mocks.play.mockImplementation((_sequence: string, _catalog: unknown, options: { playbackId: string }) => {
		id = options.playbackId
		return Promise.resolve({ ok: true, looping: true, playbackId: id })
	})
	mocks.breathing.mockImplementation(() => Promise.resolve({ status: { playing: true, playbackId: id } }))
	await render()
	await click(button("Replay"))
	expect(button("Stop").querySelector('[aria-hidden="true"]')?.textContent).toBe("■")
	mocks.breathing.mockResolvedValue({ status: { playing: true, playbackId: "a-new-automatic-loop" } })
	await act(async () => {
		await vi.advanceTimersByTimeAsync(750)
	})
	expect(button("Replay")).toBeTruthy()
	view!.unmount()
	view = undefined
	expect(mocks.stop).not.toHaveBeenCalled()
})
it("reports missing sounds without altering the original receipt", async () => {
	mocks.play.mockRejectedValue(new Error("Unknown or unavailable sound: removed-preset"))
	await render()
	await click(button("Replay"))
	expect(view!.container.querySelector('[role="alert"]')?.textContent).toContain("removed-preset")
	expect(button("Replay")).toBeTruthy()
	expect(view!.container.querySelector('[aria-label="Original sound receipt"]')?.textContent).toBe("<sfx> ✓")
})

it("cancels only its manual replay when the chat element unmounts", async () => {
	let signal: AbortSignal | undefined
	mocks.play.mockImplementation((_sequence: string, _catalog: unknown, options: { signal: AbortSignal }) => {
		signal = options.signal
		return new Promise((_resolve, reject) =>
			signal!.addEventListener("abort", () => reject(new Error("Cancelled")), { once: true }),
		)
	})
	await render()
	await click(button("Replay"))
	const id = (mocks.play.mock.calls[0][2] as { playbackId: string }).playbackId
	view!.unmount()
	view = undefined
	expect(signal?.aborted).toBe(true)
	expect(mocks.stop).toHaveBeenCalledWith(id)
})

it("waits for an original pending action instead of racing its autoplay", async () => {
	view = await renderUi(<ShortcodePart call={call} parts={[call]} />)
	expect(button("Replay").disabled).toBe(true)
	expect(button("Replay").title).toContain("Waiting for automatic playback")
	await click(button("Replay"))
	expect(mocks.play).not.toHaveBeenCalled()
})

it("can replay on HTTP installations without crypto.randomUUID", async () => {
	const original = globalThis.crypto
	vi.stubGlobal("crypto", { getRandomValues: original.getRandomValues.bind(original) })
	try {
		await render()
		await click(button("Replay"))
		expect((mocks.play.mock.calls[0][2] as { playbackId: string }).playbackId).toMatch(/^sfx-[0-9a-f-]{36}$/)
	} finally {
		vi.unstubAllGlobals()
	}
})
