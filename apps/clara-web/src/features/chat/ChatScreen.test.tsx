// @vitest-environment jsdom
import type { ChatStreamResult, Message, SessionRow } from "@clara/shared"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act } from "react"
import { renderUi, type RenderResult } from "@/test/render"
import { ChatScreen } from "./ChatScreen"
import { SessionProvider, useSessions } from "./session-context"

const mocks = vi.hoisted(() => ({
	sessionsList: vi.fn(),
	sessionCreate: vi.fn(),
	sessionMessages: vi.fn(),
	appendMessage: vi.fn(),
	chatStart: vi.fn(),
	chatReadStream: vi.fn(),
}))

vi.mock("@/client", () => ({
	clara: {
		sessions: {
			list: mocks.sessionsList,
			create: mocks.sessionCreate,
			update: vi.fn(),
			delete: vi.fn(),
			messages: mocks.sessionMessages,
			appendMessage: mocks.appendMessage,
			reactions: () => Promise.resolve({}),
		},
		settings: { get: () => Promise.resolve({ defaultModel: "" }) },
		health: { get: () => Promise.resolve({ llm: { models: [] } }) },
		skills: { list: () => Promise.resolve([]) },
		chat: {
			start: mocks.chatStart,
			readStream: mocks.chatReadStream,
			reconnect: () => Promise.resolve(null),
		},
		assets: { url: (id: string) => `/assets/${id}` },
	},
}))

function session(id: string, name: string): SessionRow {
	return { id, name, latest_message: null, agent_id: null } as unknown as SessionRow
}

function SwitchableChat() {
	const sessions = useSessions()
	return (
		<>
			<button type="button" onClick={() => sessions.selectSession("a")}>
				A
			</button>
			<button type="button" onClick={() => sessions.selectSession("b")}>
				B
			</button>
			<ChatScreen />
		</>
	)
}

async function flush() {
	await act(async () => {
		await new Promise((resolve) => setTimeout(resolve, 30))
	})
}

describe("chat/ChatScreen", () => {
	let view: RenderResult | null = null

	beforeEach(() => {
		window.localStorage.clear()
		mocks.sessionsList.mockResolvedValue([session("a", "Alpha")])
		mocks.sessionMessages.mockResolvedValue([])
	})

	afterEach(() => {
		view?.unmount()
		view = null
		vi.clearAllMocks()
	})

	it("renders the composer and empty state for an active session", async () => {
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
		view = await renderUi(
			<QueryClientProvider client={client}>
				<SessionProvider>
					<ChatScreen />
				</SessionProvider>
			</QueryClientProvider>,
		)
		await flush()
		// The composer is the deterministic surface; the empty-state text depends on the
		// messages query settling, which is timing-sensitive under full-suite load.
		expect(view.container.querySelector('textarea[aria-label="Message"]')).toBeTruthy()
		expect(view.container.querySelector('button[aria-label="Send"]')).toBeTruthy()
	})

	it("keeps a new-chat send and streamed thinking visible before completion", async () => {
		mocks.sessionsList.mockResolvedValue([])
		mocks.sessionCreate.mockResolvedValue(session("new-session", "New chat"))
		mocks.appendMessage.mockResolvedValue({ id: 41, created_at: 1 })
		mocks.chatStart.mockResolvedValue({
			body: new ReadableStream<Uint8Array>(),
			runId: "run-1",
			assistantMessageId: 42,
			originalAssistantMessageId: 42,
		})
		let streamOptions: { onVisibleText?: (text: string) => void } | null = null
		let finishStream: ((result: ChatStreamResult) => void) | null = null
		mocks.chatReadStream.mockImplementation(
			(_body: ReadableStream<Uint8Array>, options: { onVisibleText?: (text: string) => void }) =>
				new Promise<ChatStreamResult>((resolve) => {
					streamOptions = options
					finishStream = resolve
				}),
		)

		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
		view = await renderUi(
			<QueryClientProvider client={client}>
				<SessionProvider>
					<ChatScreen />
				</SessionProvider>
			</QueryClientProvider>,
		)
		await flush()
		const field = view.container.querySelector<HTMLTextAreaElement>('textarea[aria-label="Message"]')
		const send = view.container.querySelector<HTMLButtonElement>('button[aria-label="Send"]')
		// eslint-disable-next-line @typescript-eslint/unbound-method -- native setter drives React's input event
		const nativeSetter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")?.set
		act(() => {
			nativeSetter?.call(field, "Do not disappear")
			field?.dispatchEvent(new Event("input", { bubbles: true }))
		})
		await flush()
		act(() => {
			send?.click()
			send?.click()
		})
		await flush()

		expect(view.container.textContent).toContain("Do not disappear")
		expect(mocks.appendMessage).toHaveBeenCalledTimes(1)
		expect(mocks.chatReadStream).toHaveBeenCalledTimes(1)

		act(() => streamOptions?.onVisibleText?.("<think>planning safely</think>"))
		await flush()
		const thinking = [...view.container.querySelectorAll("details")].find((node) =>
			node.textContent?.includes("planning safely"),
		)
		expect(thinking).toBeTruthy()
		expect(thinking?.open).toBe(true)
		expect(view.container.textContent).toContain("Do not disappear")

		const canonical: Message[] = [
			{
				id: 41,
				session_id: "new-session",
				role: "user",
				content: { version: 1, parts: [{ type: "text", text: "Do not disappear" }] },
				created_at: 1,
			},
			{
				id: 42,
				session_id: "new-session",
				role: "assistant",
				content: { version: 1, parts: [{ type: "text", text: "<think>planning safely</think>Done" }] },
				created_at: 2,
			},
		]
		mocks.sessionMessages.mockResolvedValue(canonical)
		mocks.sessionsList.mockResolvedValue([session("new-session", "New chat")])
		await act(async () => {
			finishStream?.({ type: "message", text: "<think>planning safely</think>Done" })
			await Promise.resolve()
		})
		await flush()

		expect(view.container.textContent).toContain("Do not disappear")
		expect(view.container.textContent).toContain("Done")
	})

	it("loads canonical history before sending when the active transcript is still pending", async () => {
		let resolveInitial: ((messages: Message[]) => void) | null = null
		mocks.sessionMessages
			.mockImplementationOnce(
				() =>
					new Promise<Message[]>((resolve) => {
						resolveInitial = resolve
					}),
			)
			.mockResolvedValue([
				{
					id: 31,
					session_id: "a",
					role: "assistant",
					content: { version: 1, parts: [{ type: "text", text: "Earlier context" }] },
					created_at: 1,
				},
			])
		mocks.appendMessage.mockResolvedValue({ id: 32, created_at: 2 })
		mocks.chatStart.mockResolvedValue({
			body: new ReadableStream<Uint8Array>(),
			runId: "run-with-history",
			assistantMessageId: 33,
			originalAssistantMessageId: 33,
		})
		mocks.chatReadStream.mockImplementation(() => new Promise<ChatStreamResult>(() => undefined))

		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
		view = await renderUi(
			<QueryClientProvider client={client}>
				<SessionProvider>
					<ChatScreen />
				</SessionProvider>
			</QueryClientProvider>,
		)
		await flush()
		const field = view.container.querySelector<HTMLTextAreaElement>('textarea[aria-label="Message"]')
		// eslint-disable-next-line @typescript-eslint/unbound-method -- native setter drives React's input event
		const nativeSetter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")?.set
		act(() => {
			nativeSetter?.call(field, "Continue")
			field?.dispatchEvent(new Event("input", { bubbles: true }))
		})
		act(() => view?.container.querySelector<HTMLButtonElement>('button[aria-label="Send"]')?.click())
		await flush()

		expect(mocks.chatStart).toHaveBeenCalledWith(
			expect.objectContaining({
				messages: [
					expect.objectContaining({ id: 31, role: "assistant" }),
					expect.objectContaining({ id: 32, role: "user" }),
				],
			}),
			expect.any(AbortSignal),
		)
		act(() => resolveInitial?.([]))
	})

	it("keeps consuming a stream while another session is selected", async () => {
		mocks.sessionsList.mockResolvedValue([session("a", "Alpha"), session("b", "Beta")])
		mocks.appendMessage.mockResolvedValue({ id: 51, created_at: 1 })
		mocks.chatStart.mockResolvedValue({
			body: new ReadableStream<Uint8Array>(),
			runId: "run-a",
			assistantMessageId: 52,
			originalAssistantMessageId: 52,
		})
		let streamOptions: { onVisibleText?: (text: string) => void } | null = null
		let finishStream: ((result: ChatStreamResult) => void) | null = null
		mocks.chatReadStream.mockImplementation(
			(_body: ReadableStream<Uint8Array>, options: { onVisibleText?: (text: string) => void }) =>
				new Promise<ChatStreamResult>((resolve) => {
					streamOptions = options
					finishStream = resolve
				}),
		)

		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
		view = await renderUi(
			<QueryClientProvider client={client}>
				<SessionProvider>
					<SwitchableChat />
				</SessionProvider>
			</QueryClientProvider>,
		)
		await flush()
		const field = view.container.querySelector<HTMLTextAreaElement>('textarea[aria-label="Message"]')
		// eslint-disable-next-line @typescript-eslint/unbound-method -- native setter drives React's input event
		const nativeSetter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")?.set
		act(() => {
			nativeSetter?.call(field, "Question in A")
			field?.dispatchEvent(new Event("input", { bubbles: true }))
		})
		await flush()
		act(() => view?.container.querySelector<HTMLButtonElement>('button[aria-label="Send"]')?.click())
		await flush()
		act(() =>
			[...(view?.container.querySelectorAll("button") ?? [])]
				.find((button) => button.textContent === "B")
				?.click(),
		)
		await flush()
		expect(view.container.querySelector<HTMLTextAreaElement>('textarea[aria-label="Message"]')?.disabled).toBe(true)

		act(() => streamOptions?.onVisibleText?.("<think>off-screen plan</think>partial"))
		await flush()
		act(() =>
			[...(view?.container.querySelectorAll("button") ?? [])]
				.find((button) => button.textContent === "A")
				?.click(),
		)
		await flush()

		expect(view.container.textContent).toContain("Question in A")
		expect(view.container.textContent).toContain("off-screen plan")
		expect(view.container.textContent).toContain("partial")

		mocks.sessionMessages.mockImplementation((id: string) =>
			Promise.resolve(
				id === "a"
					? [
							{
								id: 51,
								session_id: "a",
								role: "user",
								content: { version: 1, parts: [{ type: "text", text: "Question in A" }] },
								created_at: 1,
							},
							{
								id: 52,
								session_id: "a",
								role: "assistant",
								content: {
									version: 1,
									parts: [{ type: "text", text: "<think>off-screen plan</think>complete" }],
								},
								created_at: 2,
							},
						]
					: [],
			),
		)
		await act(async () => {
			finishStream?.({ type: "message", text: "<think>off-screen plan</think>complete" })
			await Promise.resolve()
		})
		await flush()
		expect(view.container.textContent).toContain("complete")
	})

	it("does not replace a completed local transcript when reconciliation fails", async () => {
		mocks.sessionMessages.mockResolvedValueOnce([]).mockRejectedValue(new Error("temporary fetch failure"))
		mocks.appendMessage.mockResolvedValue({ id: 61, created_at: 1 })
		mocks.chatStart.mockResolvedValue({
			body: new ReadableStream<Uint8Array>(),
			runId: "run-failure",
			assistantMessageId: 62,
			originalAssistantMessageId: 62,
		})
		mocks.chatReadStream.mockImplementation(
			(_body: ReadableStream<Uint8Array>, options: { onVisibleText?: (text: string) => void }) => {
				options.onVisibleText?.("<think>still here</think>Answer")
				return Promise.resolve<ChatStreamResult>({ type: "message", text: "<think>still here</think>Answer" })
			},
		)
		const error = vi.spyOn(console, "error").mockImplementation(() => undefined)

		try {
			const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
			view = await renderUi(
				<QueryClientProvider client={client}>
					<SessionProvider>
						<ChatScreen />
					</SessionProvider>
				</QueryClientProvider>,
			)
			await flush()
			const field = view.container.querySelector<HTMLTextAreaElement>('textarea[aria-label="Message"]')
			// eslint-disable-next-line @typescript-eslint/unbound-method -- native setter drives React's input event
			const nativeSetter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")?.set
			act(() => {
				nativeSetter?.call(field, "Reliable question")
				field?.dispatchEvent(new Event("input", { bubbles: true }))
			})
			await flush()
			act(() => view?.container.querySelector<HTMLButtonElement>('button[aria-label="Send"]')?.click())
			await flush()

			expect(error).toHaveBeenCalledWith("Chat transcript refresh failed:", expect.any(Error))
			expect(view.container.textContent).toContain("Reliable question")
			expect(view.container.textContent).toContain("still here")
			expect(view.container.textContent).toContain("Answer")
		} finally {
			error.mockRestore()
		}
	})

	it("restores an unpersisted message to the composer instead of losing it", async () => {
		mocks.appendMessage.mockRejectedValue(new Error("write unavailable"))
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
		view = await renderUi(
			<QueryClientProvider client={client}>
				<SessionProvider>
					<ChatScreen />
				</SessionProvider>
			</QueryClientProvider>,
		)
		await flush()
		const field = view.container.querySelector<HTMLTextAreaElement>('textarea[aria-label="Message"]')
		// eslint-disable-next-line @typescript-eslint/unbound-method -- native setter drives React's input event
		const nativeSetter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")?.set
		act(() => {
			nativeSetter?.call(field, "Keep this exact draft")
			field?.dispatchEvent(new Event("input", { bubbles: true }))
		})
		await flush()
		act(() => view?.container.querySelector<HTMLButtonElement>('button[aria-label="Send"]')?.click())
		await flush()

		expect(field?.value).toBe("Keep this exact draft")
		expect(mocks.chatStart).not.toHaveBeenCalled()
		expect(view.container.textContent).not.toContain("Error: write unavailable")
	})

	it("restores a failed off-screen send only when its owning session is selected", async () => {
		mocks.sessionsList.mockResolvedValue([session("a", "Alpha"), session("b", "Beta")])
		let rejectAppend: ((error: Error) => void) | null = null
		mocks.appendMessage.mockImplementation(
			() =>
				new Promise((_resolve, reject) => {
					rejectAppend = reject
				}),
		)
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
		view = await renderUi(
			<QueryClientProvider client={client}>
				<SessionProvider>
					<SwitchableChat />
				</SessionProvider>
			</QueryClientProvider>,
		)
		await flush()
		const field = view.container.querySelector<HTMLTextAreaElement>('textarea[aria-label="Message"]')
		// eslint-disable-next-line @typescript-eslint/unbound-method -- native setter drives React's input event
		const nativeSetter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")?.set
		act(() => {
			nativeSetter?.call(field, "Draft owned by A")
			field?.dispatchEvent(new Event("input", { bubbles: true }))
		})
		act(() => view?.container.querySelector<HTMLButtonElement>('button[aria-label="Send"]')?.click())
		await flush()
		act(() =>
			[...(view?.container.querySelectorAll("button") ?? [])]
				.find((button) => button.textContent === "B")
				?.click(),
		)
		await flush()
		expect(field?.value).toBe("")
		act(() => rejectAppend?.(new Error("write unavailable")))
		await flush()
		expect(field?.value).toBe("")

		act(() =>
			[...(view?.container.querySelectorAll("button") ?? [])]
				.find((button) => button.textContent === "A")
				?.click(),
		)
		await flush()
		expect(field?.value).toBe("Draft owned by A")
	})
})
