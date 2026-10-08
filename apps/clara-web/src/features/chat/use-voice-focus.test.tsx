// @vitest-environment jsdom
import { act, useState } from "react"
import { beforeEach, expect, it, vi } from "vitest"
import { renderUi } from "@/test/render"
const mocks = vi.hoisted(() => ({
	focus: vi.fn<
		(
			id: string,
			sessionId: string | null,
			sequence: number,
			claim?: boolean,
			paused?: boolean,
		) => Promise<{ accepted: boolean }>
	>(() => Promise.resolve({ accepted: true })),
}))
vi.mock("@/client", () => ({ clara: { audio: { focusVoice: mocks.focus } } }))
import { useVoiceFocus } from "./use-voice-focus"
function Probe() {
	const [chat, setChat] = useState("first")
	const voice = useVoiceFocus(chat)
	return (
		<>
			<button onClick={() => setChat("second")}>Switch</button>
			<button onClick={() => setChat("first")}>First</button>
			<button onClick={voice.togglePaused}>{voice.paused ? "Resume" : "Pause"}</button>
		</>
	)
}
beforeEach(() => {
	vi.clearAllMocks()
	localStorage.clear()
})
it("claims the open chat, releases hidden/closed chats and sends increasing sequences when switching", async () => {
	let visibility = "visible"
	Object.defineProperty(document, "visibilityState", { configurable: true, get: () => visibility })
	const rendered = await renderUi(<Probe />)
	try {
		expect(mocks.focus.mock.calls.at(-1)).toEqual([expect.any(String), "first", 1, true, false])
		await act(async () => {
			rendered.container.querySelector("button")!.click()
			await Promise.resolve()
		})
		expect(mocks.focus.mock.calls.slice(-2).map((call) => call[1])).toEqual([null, "second"])
		visibility = "hidden"
		await act(async () => {
			document.dispatchEvent(new Event("visibilitychange"))
			await Promise.resolve()
		})
		expect(mocks.focus.mock.calls.at(-1)?.[1]).toBeNull()
		visibility = "visible"
		await act(async () => {
			document.dispatchEvent(new Event("visibilitychange"))
			await Promise.resolve()
		})
		expect(mocks.focus.mock.calls.at(-1)?.[1]).toBe("second")
	} finally {
		rendered.unmount()
		Reflect.deleteProperty(document, "visibilityState")
	}
	expect(mocks.focus.mock.calls.at(-1)?.[1]).toBeNull()
	const sequences = mocks.focus.mock.calls.map((call) => call[2])
	expect(sequences).toEqual(sequences.map((_, index) => index + 1))
})

it("keeps pause through heartbeat and focus renewal, and only pauses the selected chat", async () => {
	vi.useFakeTimers()
	Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" })
	const rendered = await renderUi(<Probe />)
	const click = async (label: string) =>
		act(async () => {
			Array.from(rendered.container.querySelectorAll("button"))
				.find((button) => button.textContent === label)!
				.click()
			await Promise.resolve()
		})
	try {
		await click("Pause")
		expect(mocks.focus.mock.calls.at(-1)).toEqual([expect.any(String), "first", expect.any(Number), true, true])
		await act(async () => {
			await vi.advanceTimersByTimeAsync(5000)
		})
		expect(mocks.focus.mock.calls.at(-1)?.slice(1)).toEqual(["first", expect.any(Number), false, true])
		await act(async () => {
			window.dispatchEvent(new Event("focus"))
			await Promise.resolve()
		})
		expect(mocks.focus.mock.calls.at(-1)?.[4]).toBe(true)
		await click("Switch")
		expect(mocks.focus.mock.calls.at(-1)?.[4]).toBe(false)
		await click("First")
		expect(mocks.focus.mock.calls.at(-1)?.[4]).toBe(true)
		await click("Resume")
		expect(mocks.focus.mock.calls.at(-1)?.[4]).toBe(false)
	} finally {
		rendered.unmount()
		vi.useRealTimers()
		Reflect.deleteProperty(document, "visibilityState")
	}
})

it("restores the pause before the first focus claim after remount, and persists resume", async () => {
	Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" })
	let rendered = await renderUi(<Probe />)
	try {
		await act(async () => {
			Array.from(rendered.container.querySelectorAll("button"))
				.find((button) => button.textContent === "Pause")!
				.click()
			await Promise.resolve()
		})
		rendered.unmount()
		mocks.focus.mockClear()
		rendered = await renderUi(<Probe />)
		expect(mocks.focus.mock.calls[0]).toEqual([expect.any(String), "first", 1, true, true])
		await act(async () => {
			Array.from(rendered.container.querySelectorAll("button"))
				.find((button) => button.textContent === "Resume")!
				.click()
			await Promise.resolve()
		})
		rendered.unmount()
		mocks.focus.mockClear()
		rendered = await renderUi(<Probe />)
		expect(mocks.focus.mock.calls[0]).toEqual([expect.any(String), "first", 1, true, false])
	} finally {
		rendered.unmount()
		Reflect.deleteProperty(document, "visibilityState")
	}
})
