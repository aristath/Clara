// @vitest-environment jsdom
import { act, useState } from "react"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import type { VoiceListenerStatus } from "@clara/shared"
import { renderUi } from "@/test/render"
const mocks = vi.hoisted(() => ({ status: vi.fn(), submit: vi.fn(), draft: vi.fn() }))
vi.mock("@/client", () => ({ clara: { audio: { voiceStatus: mocks.status } } }))
vi.mock("@/live-client", () => ({
	live: {
		subscribeLevel: () => () => {
			/* Voice tests do not create audio subscriptions. */
		},
	},
}))
import { useVoiceStatus, voicePreview, voiceStatusLabel } from "./use-voice-status"
import { Composer } from "./composer/Composer"
function snapshot(update: Partial<VoiceListenerStatus> = {}): VoiceListenerStatus {
	return {
		phase: "listening",
		partial: "",
		error: "",
		owned: true,
		sessionId: "first",
		clientId: "client",
		mode: "wake",
		utteranceId: null,
		wakeDetected: false,
		...update,
	}
}
function Probe() {
	const [chat, setChat] = useState("first")
	const [enabled, setEnabled] = useState(true)
	const status = useVoiceStatus(chat, "client", enabled)
	return (
		<>
			<button onClick={() => setChat("second")}>Switch</button>
			<button onClick={() => setEnabled((value) => !value)}>Toggle</button>
			<Composer
				voiceStatus={status}
				draft="my unsent draft"
				onDraftChange={mocks.draft}
				onKeyDown={vi.fn()}
				onSubmit={mocks.submit}
				placeholder="Message Clara…"
				canSend={true}
				isRunning={false}
				onStop={vi.fn()}
				uploading={false}
				onUpload={vi.fn()}
				pendingAttachments={[]}
				uploadError=""
				onRemoveAttachment={vi.fn()}
			/>
		</>
	)
}
let visibility = "visible"
beforeEach(() => {
	vi.resetAllMocks()
	vi.useFakeTimers()
	visibility = "visible"
	Object.defineProperty(document, "visibilityState", { configurable: true, get: () => visibility })
	mocks.status.mockResolvedValue(snapshot())
})
afterEach(() => {
	vi.useRealTimers()
	Reflect.deleteProperty(document, "visibilityState")
})
const poll = () =>
	act(async () => {
		await vi.advanceTimersByTimeAsync(250)
	})
it("shows listening, wake detection and revisable transcripts inside the composer without overwriting or submitting drafts", async () => {
	const rendered = await renderUi(<Probe />)
	try {
		expect(rendered.container.querySelector('[role="status"]')?.textContent).toBe("Listening for wake word")
		mocks.status.mockResolvedValue(snapshot({ phase: "recording", partial: "Open the", wakeDetected: true }))
		await poll()
		expect(rendered.container.querySelector('[role="status"]')?.textContent).toContain("Wake word detected")
		expect(rendered.container.querySelector(".composer-input output")?.textContent).toBe("Open the")
		mocks.status.mockResolvedValue(
			snapshot({ phase: "recording", partial: "Open my calendar", wakeDetected: true }),
		)
		await poll()
		expect(rendered.container.querySelector("output")?.textContent).toBe("Open my calendar")
		expect(rendered.container.querySelector("textarea")?.value).toBe("my unsent draft")
		expect(mocks.draft).not.toHaveBeenCalled()
		expect(mocks.submit).not.toHaveBeenCalled()
		mocks.status.mockResolvedValue(snapshot({ partial: "completed words" }))
		await poll()
		expect(rendered.container.querySelector("output")).toBeNull()
	} finally {
		rendered.unmount()
	}
	expect(vi.getTimerCount()).toBe(0)
})
it("serializes requests, ignores late responses after chat switches, and hides background transcripts immediately", async () => {
	let resolve!: (value: VoiceListenerStatus) => void
	mocks.status.mockReturnValueOnce(
		new Promise((done) => {
			resolve = done
		}),
	)
	const rendered = await renderUi(<Probe />)
	try {
		await poll()
		expect(mocks.status).toHaveBeenCalledTimes(1)
		await act(async () => {
			await Promise.resolve()
			rendered.container.querySelector("button")!.click()
		})
		expect(mocks.status.mock.calls.at(-1)).toEqual(["second", "client"])
		await act(async () => {
			await Promise.resolve()
			resolve(snapshot({ phase: "recording", partial: "old private words" }))
		})
		expect(rendered.container.querySelector("output")).toBeNull()
		mocks.status.mockResolvedValue(snapshot({ sessionId: "second", phase: "recording", partial: "new words" }))
		await poll()
		expect(rendered.container.querySelector("output")?.textContent).toBe("new words")
		await act(async () => {
			await Promise.resolve()
			visibility = "hidden"
			document.dispatchEvent(new Event("visibilitychange"))
		})
		expect(rendered.container.querySelector("output")).toBeNull()
		const requests = mocks.status.mock.calls.length
		await poll()
		expect(mocks.status).toHaveBeenCalledTimes(requests)
	} finally {
		rendered.unmount()
	}
})
it("clears a disabled composer's preview and never shows another client's snapshot", async () => {
	mocks.status.mockResolvedValue(snapshot({ phase: "recording", partial: "words" }))
	const rendered = await renderUi(<Probe />)
	try {
		expect(rendered.container.querySelector("output")?.textContent).toBe("words")
		const toggle = rendered.container.querySelectorAll("button")[1]
		await act(async () => {
			await Promise.resolve()
			toggle.click()
		})
		expect(rendered.container.querySelector("output")).toBeNull()
		mocks.status.mockReturnValue(
			new Promise<VoiceListenerStatus>(() => {
				/* simulate an in-flight request */
			}),
		)
		await act(async () => {
			await Promise.resolve()
			toggle.click()
		})
		expect(rendered.container.querySelector("output")).toBeNull()
	} finally {
		rendered.unmount()
	}
	mocks.status.mockResolvedValue(snapshot({ clientId: "other-client", phase: "recording", partial: "private" }))
	const other = await renderUi(<Probe />)
	try {
		expect(other.container.querySelector("output")).toBeNull()
	} finally {
		other.unmount()
	}
})
it("distinguishes always-on listening, paused capture, and errors without stale completed text", () => {
	expect(voiceStatusLabel(snapshot({ mode: "always-on" }))).toBe("Listening")
	expect(voiceStatusLabel(snapshot({ phase: "paused" }))).toBe("Listening paused")
	expect(voiceStatusLabel(snapshot({ phase: "error", error: "Microphone disconnected" }))).toBe(
		"Microphone disconnected",
	)
	expect(voicePreview(snapshot({ phase: "paused", partial: "old" }))).toBe("")
	expect(voicePreview(snapshot({ phase: "error", partial: "incomplete" }))).toBe("incomplete")
})
