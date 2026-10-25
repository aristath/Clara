// @vitest-environment jsdom
import { act, useRef, useState } from "react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { textContent } from "@clara/shared"
import { renderUi, type RenderResult } from "@/test/render"
import { useReadReceipts } from "./use-read-receipts"

const markRead = vi.hoisted(() => vi.fn())
vi.mock("@/client", () => ({ clara: { sessions: { markRead } } }))
const token = "a".repeat(64)
let callback: IntersectionObserverCallback
let observed: Element[]
let focused: boolean, visibility: DocumentVisibilityState, bottom: number
let view: RenderResult | undefined
let client: QueryClient
const rectangle = (top: number, bottom: number) => ({
	x: 0,
	y: top,
	top,
	bottom,
	left: 0,
	right: 200,
	width: 200,
	height: bottom - top,
	toJSON: () => ({}),
})
function Harness({ initial = true }: { initial?: boolean }) {
	const root = useRef<HTMLDivElement>(null)
	const [shown, setShown] = useState(initial)
	const messages = [{ id: 1, role: "assistant" as const, content: textContent("Answer"), read_token: token }]
	useReadReceipts("chat", messages, root, false, shown ? 10 : 0)
	return (
		<>
			<button onClick={() => setShown(true)}>Load more</button>
			<div ref={root} className="viewport">
				{shown && <span data-read-message-id="1" data-read-token={token} />}
			</div>
		</>
	)
}
beforeEach(() => {
	observed = []
	focused = true
	visibility = "visible"
	bottom = 100
	markRead.mockReset().mockResolvedValue({ session: { unread: false }, read: [{ id: 1, token }] })
	vi.spyOn(document, "hasFocus").mockImplementation(() => focused)
	vi.spyOn(document, "visibilityState", "get").mockImplementation(() => visibility)
	vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
		return this.classList.contains("viewport") ? rectangle(0, 200) : rectangle(bottom - 1, bottom)
	})
	class Observer {
		constructor(next: IntersectionObserverCallback) {
			callback = next
		}
		observe(element: Element) {
			observed.push(element)
		}
		disconnect() {
			/* Test observer has no physical resources. */
		}
	}
	vi.stubGlobal("IntersectionObserver", Observer)
	client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
})
afterEach(() => {
	view?.unmount()
	view = undefined
	client.clear()
	vi.restoreAllMocks()
	vi.unstubAllGlobals()
	vi.useRealTimers()
})
async function mount(initial = true) {
	view = await renderUi(
		<QueryClientProvider client={client}>
			<Harness initial={initial} />
		</QueryClientProvider>,
	)
}
async function intersect(visible = true) {
	await act(async () => {
		callback(
			[
				{
					target: observed.at(-1)!,
					isIntersecting: visible,
					intersectionRatio: visible ? 1 : 0,
				} as IntersectionObserverEntry,
			],
			{} as IntersectionObserver,
		)
		await Promise.resolve()
	})
}
async function signal(target: EventTarget, name: string) {
	await act(async () => {
		target.dispatchEvent(new Event(name))
		await Promise.resolve()
	})
}
it("acknowledges a completed reply only after its marker is visible", async () => {
	await mount()
	expect(markRead).not.toHaveBeenCalled()
	await intersect(false)
	expect(markRead).not.toHaveBeenCalled()
	await intersect()
	expect(markRead).toHaveBeenCalledExactlyOnceWith("chat", [{ id: 1, token }], expect.any(AbortSignal))
	await intersect()
	expect(markRead).toHaveBeenCalledTimes(1)
})
it("requires both a visible document and a focused window", async () => {
	focused = false
	await mount()
	await intersect()
	expect(markRead).not.toHaveBeenCalled()
	focused = true
	visibility = "hidden"
	await signal(window, "focus")
	expect(markRead).not.toHaveBeenCalled()
	visibility = "visible"
	await signal(document, "visibilitychange")
	expect(markRead).toHaveBeenCalledTimes(1)
})
it("does not mark a reply hidden behind an open sidebar or modal, then reads it after the overlay closes", async () => {
	const overlay = document.createElement("div")
	overlay.setAttribute("role", "dialog")
	overlay.setAttribute("aria-modal", "true")
	document.body.append(overlay)
	await mount()
	await intersect()
	expect(markRead).not.toHaveBeenCalled()
	await act(async () => {
		overlay.remove()
		await Promise.resolve()
	})
	expect(markRead).toHaveBeenCalledTimes(1)
})
it("leaves a reply unread while scrolled above its end", async () => {
	bottom = 300
	await mount()
	await intersect()
	expect(markRead).not.toHaveBeenCalled()
	bottom = 100
	await signal(view!.container.querySelector(".viewport")!, "scroll")
	expect(markRead).toHaveBeenCalledTimes(1)
})
it("observes older replies when loading earlier history", async () => {
	await mount(false)
	expect(markRead).not.toHaveBeenCalled()
	act(() => view!.container.querySelector<HTMLButtonElement>("button")!.click())
	await intersect()
	expect(markRead).toHaveBeenCalledTimes(1)
})
it("refreshes authoritative state after a stale receipt instead of optimistically clearing it", async () => {
	markRead.mockResolvedValue({ session: { unread: true }, read: [] })
	const invalidate = vi.spyOn(client, "invalidateQueries")
	await mount()
	await intersect()
	expect(invalidate).toHaveBeenCalledWith({ queryKey: ["sessions"] })
	expect(invalidate).toHaveBeenCalledWith({ queryKey: ["session-messages", "chat"] })
	expect(markRead).toHaveBeenCalledTimes(1)
})
it("backs off after network failures without an immediate retry loop", async () => {
	vi.useFakeTimers()
	markRead.mockRejectedValueOnce(new Error("Offline"))
	await mount()
	await intersect()
	expect(markRead).toHaveBeenCalledTimes(1)
	await act(async () => {
		await vi.advanceTimersByTimeAsync(1499)
	})
	expect(markRead).toHaveBeenCalledTimes(1)
	await act(async () => {
		await vi.advanceTimersByTimeAsync(1)
	})
	expect(markRead).toHaveBeenCalledTimes(2)
})
