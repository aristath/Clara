// @vitest-environment jsdom
import { act } from "react"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { renderUi, type RenderResult } from "@/test/render"
import { ClaraPresence } from "./ClaraPresence"

const mocks = vi.hoisted(() => ({ get: vi.fn(), open: vi.fn() }))
vi.mock("@/client", () => ({ clara: { status: { get: mocks.get }, activity: { openStream: mocks.open } } }))
let view: RenderResult | undefined
beforeEach(() => vi.clearAllMocks())
afterEach(() => view?.unmount())

it("shows saved presence, receives a live update and aborts its subscription on unmount", async () => {
	let stream!: ReadableStreamDefaultController<Uint8Array>
	mocks.get.mockResolvedValue({ status: { text: "Reading", updatedAt: 10 } })
	mocks.open.mockResolvedValue(
		new ReadableStream<Uint8Array>({
			start(controller) {
				stream = controller
			},
		}),
	)
	view = await renderUi(<ClaraPresence />)
	await act(async () => {
		await Promise.resolve()
	})
	expect(view.container.querySelector('[role="status"]')?.textContent).toBe("Reading")
	await act(async () => {
		stream.enqueue(
			new TextEncoder().encode(
				'data: {"seq":4,"ts":"now","type":"status.updated","event":{"status":{"text":"Thinking","updatedAt":20}}}\n\n',
			),
		)
		await Promise.resolve()
	})
	expect(view.container.querySelector('[role="status"]')?.textContent).toBe("Thinking")
	expect(view.container.querySelector('[role="status"]')?.getAttribute("title")).toBe("Thinking")
	const signal = mocks.open.mock.calls[0][1] as AbortSignal
	view.unmount()
	expect(signal.aborted).toBe(true)
})

it("does not let old replayed presence overwrite a newer persisted status", async () => {
	mocks.get.mockResolvedValue({ status: { text: "Current", updatedAt: 30 } })
	mocks.open.mockResolvedValue(
		new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(
					new TextEncoder().encode(
						'data: {"seq":1,"ts":"old","type":"status.updated","event":{"status":{"text":"Old","updatedAt":10}}}\n\n',
					),
				)
			},
		}),
	)
	view = await renderUi(<ClaraPresence />)
	await act(async () => {
		await Promise.resolve()
	})
	expect(view.container.querySelector('[role="status"]')?.textContent).toBe("Current")
})
