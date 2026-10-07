// @vitest-environment jsdom
import { act, useState } from "react"
import { expect, it, vi } from "vitest"
import { renderUi } from "@/test/render"
const mocks = vi.hoisted(() => ({
	focus: vi.fn<
		(id: string, sessionId: string | null, sequence: number, claim?: boolean) => Promise<{ accepted: boolean }>
	>(() => Promise.resolve({ accepted: true })),
}))
vi.mock("@/client", () => ({ clara: { audio: { focusVoice: mocks.focus } } }))
import { useVoiceFocus } from "./use-voice-focus"
function Probe() {
	const [chat, setChat] = useState("first")
	useVoiceFocus(chat)
	return <button onClick={() => setChat("second")}>Switch</button>
}
it("claims the open chat, releases hidden/closed chats and sends increasing sequences when switching", async () => {
	let visibility = "visible"
	Object.defineProperty(document, "visibilityState", { configurable: true, get: () => visibility })
	const rendered = await renderUi(<Probe />)
	try {
		expect(mocks.focus.mock.calls.at(-1)).toEqual([expect.any(String), "first", 1, true])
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
