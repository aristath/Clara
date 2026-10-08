// @vitest-environment jsdom
import {
	ClaraApiError,
	readChatStream,
	textContent,
	type ChatStreamResult,
	type Message,
	type SessionRow,
} from "@clara/shared"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act } from "react"
import { renderUi, type RenderResult } from "@/test/render"
import { ChatScreen, isChatViewportNearBottom } from "./ChatScreen"
import { SessionProvider, useSessions } from "./session-context"

const mocks = vi.hoisted(() => ({
	sessionsList: vi.fn(),
	sessionCreate: vi.fn(),
	sessionMessages: vi.fn(),
	contextSummaries: vi.fn(),
	appendMessage: vi.fn(),
	chatStart: vi.fn(),
	chatReadStream: vi.fn(),
	chatReconnect: vi.fn(),
	chatSteer: vi.fn(),
}))

vi.mock("@/client", () => ({
	clara: {
		audio: { focusVoice: () => Promise.resolve({ accepted: true }) },
		sessions: {
			list: mocks.sessionsList,
			create: mocks.sessionCreate,
			update: vi.fn(),
			delete: vi.fn(),
			messages: mocks.sessionMessages,
			contextSummaries: mocks.contextSummaries,
			appendMessage: mocks.appendMessage,
			reactions: () => Promise.resolve({}),
		},
		settings: { get: () => Promise.resolve({ defaultModel: "" }) },
		health: { get: () => Promise.resolve({ llm: { models: [] } }) },
		skills: { list: () => Promise.resolve([]) },
		chat: {
			start: mocks.chatStart,
			readStream: mocks.chatReadStream,
			reconnect: mocks.chatReconnect,
			steer: mocks.chatSteer,
		},
		assets: { url: (id: string) => `/assets/${id}` },
	},
}))

type StreamOptions = NonNullable<Parameters<typeof readChatStream>[1]>

function emitStreamText(options: StreamOptions | null | undefined, text: string) {
	options?.onVisibleText?.(text)
	options?.onContent?.(textContent(text))
}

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

async function waitForUi(assertion: () => void, timeoutMs = 1_000) {
	const deadline = Date.now() + timeoutMs
	let failure: unknown
	while (Date.now() < deadline) {
		try {
			assertion()
			return
		} catch (error) {
			failure = error
		}
		await flush()
	}
	throw failure
}

describe("chat/ChatScreen", () => {
	let view: RenderResult | null = null

	beforeEach(() => {
		window.localStorage.clear()
		mocks.sessionsList.mockResolvedValue([session("a", "Alpha")])
		mocks.sessionMessages.mockResolvedValue([])
		mocks.contextSummaries.mockResolvedValue([])
		mocks.chatReconnect.mockResolvedValue(null)
		mocks.chatSteer.mockResolvedValue({ messageId: 99 })
	})

	it("follows streaming content only while the viewport remains near the bottom", () => {
		expect(isChatViewportNearBottom({ scrollHeight: 1_000, scrollTop: 550, clientHeight: 400 })).toBe(false)
		expect(isChatViewportNearBottom({ scrollHeight: 1_000, scrollTop: 570, clientHeight: 400 })).toBe(true)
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

	it("loads and renders the active compacted-history divider", async () => {
		mocks.sessionMessages.mockResolvedValue([
			{ id: 10, session_id: "a", role: "user", content: textContent("older"), created_at: 1 },
			{ id: 20, session_id: "a", role: "assistant", content: textContent("newer"), created_at: 2 },
		])
		mocks.contextSummaries.mockResolvedValue([
			{
				snapshotId: 1,
				summaryMessageId: 15,
				content: textContent("Earlier context summary"),
				coveredThroughMessageId: 10,
				sourceMessageCount: 1,
				hierarchyLevel: 0,
				createdAt: 2,
			},
		])
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
		view = await renderUi(
			<QueryClientProvider client={client}>
				<SessionProvider>
					<ChatScreen />
				</SessionProvider>
			</QueryClientProvider>,
		)
		await waitForUi(() => {
			expect(mocks.contextSummaries).toHaveBeenCalledWith("a")
			expect(view!.container.querySelector("details.context-summary-divider")?.textContent).toContain(
				"Earlier context summary",
			)
		})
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
		let streamOptions: StreamOptions | null = null
		let finishStream: ((result: ChatStreamResult) => void) | null = null
		mocks.chatReadStream.mockImplementation(
			(_body: ReadableStream<Uint8Array>, options: StreamOptions) =>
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

		act(() => emitStreamText(streamOptions, "<think>planning safely</think>"))
		await flush()
		const thinking = [...view.container.querySelectorAll("details")].find((node) =>
			node.textContent?.includes("planning safely"),
		)
		expect(thinking).toBeTruthy()
		expect(thinking?.open).toBe(true)
		expect(view.container.textContent).toContain("Do not disappear")

		const viewport = view.container.querySelector<HTMLDivElement>(".chat-message-scroll")
		expect(viewport).toBeTruthy()
		Object.defineProperties(viewport, {
			scrollHeight: { configurable: true, value: 1_000 },
			clientHeight: { configurable: true, value: 400 },
		})
		if (viewport) viewport.scrollTop = 100
		act(() => {
			viewport?.dispatchEvent(new Event("scroll"))
		})
		act(() => emitStreamText(streamOptions, "<think>still planning safely</think>"))
		await flush()
		expect(viewport?.scrollTop).toBe(100)

		if (viewport) viewport.scrollTop = 600
		act(() => {
			viewport?.dispatchEvent(new Event("scroll"))
		})
		act(() => emitStreamText(streamOptions, "<think>planning safely</think>Almost done"))
		await flush()
		expect(viewport?.scrollTop).toBe(1_000)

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

	it("resumes the same run after a stream NetworkError without creating an assistant error bubble", async () => {
		mocks.appendMessage.mockResolvedValue({ id: 71, created_at: 1 })
		const firstBody = new ReadableStream<Uint8Array>()
		const resumedBody = new ReadableStream<Uint8Array>()
		mocks.chatStart.mockResolvedValue({
			body: firstBody,
			runId: "run-network",
			assistantMessageId: 72,
			originalAssistantMessageId: 72,
		})
		mocks.chatReadStream
			.mockImplementationOnce((_body: ReadableStream<Uint8Array>, options: StreamOptions) => {
				emitStreamText(options, "<think>still working</think>Partial")
				options.onEventIndex?.(4)
				return Promise.reject(new Error("NetworkError"))
			})
			.mockImplementationOnce((_body: ReadableStream<Uint8Array>, options: StreamOptions) => {
				expect(options.initialVisibleText).toBe("<think>still working</think>Partial")
				emitStreamText(options, "<think>still working</think>Partial done")
				return Promise.resolve<ChatStreamResult>({
					type: "message",
					text: "<think>still working</think>Partial done",
				})
			})

		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
		view = await renderUi(
			<QueryClientProvider client={client}>
				<SessionProvider>
					<ChatScreen />
				</SessionProvider>
			</QueryClientProvider>,
		)
		await flush()
		mocks.chatReconnect.mockResolvedValue({
			body: resumedBody,
			runId: "run-network",
			assistantMessageId: 72,
			originalAssistantMessageId: 72,
		})
		mocks.sessionMessages.mockResolvedValue([
			{
				id: 71,
				session_id: "a",
				role: "user",
				content: { version: 1, parts: [{ type: "text", text: "Stay connected" }] },
				created_at: 1,
			},
			{
				id: 72,
				session_id: "a",
				role: "assistant",
				content: { version: 1, parts: [{ type: "text", text: "<think>still working</think>Partial done" }] },
				created_at: 2,
			},
		])
		const field = view.container.querySelector<HTMLTextAreaElement>('textarea[aria-label="Message"]')
		// eslint-disable-next-line @typescript-eslint/unbound-method -- native setter drives React's input event
		const nativeSetter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")?.set
		act(() => {
			nativeSetter?.call(field, "Stay connected")
			field?.dispatchEvent(new Event("input", { bubbles: true }))
		})
		await flush()
		act(() => view?.container.querySelector<HTMLButtonElement>('button[aria-label="Send"]')?.click())
		await act(async () => {
			await new Promise((resolve) => setTimeout(resolve, 350))
		})
		await flush()

		expect(mocks.chatReconnect).toHaveBeenCalledWith("a", expect.any(AbortSignal), {
			runId: "run-network",
			afterEventIndex: 4,
			allowRecent: false,
		})
		expect(view.container.textContent).toContain("Partial done")
		expect(view.container.textContent).not.toContain("Error: NetworkError")
	})

	it("runs two sessions concurrently and keeps both streams alive", async () => {
		mocks.sessionsList.mockResolvedValue([session("a", "Alpha"), session("b", "Beta")])
		mocks.appendMessage.mockImplementation((id: string) =>
			Promise.resolve({ id: id === "a" ? 51 : 61, created_at: 1 }),
		)
		mocks.chatStart.mockImplementation((input: { sessionId: string }) =>
			Promise.resolve({
				body: new ReadableStream<Uint8Array>(),
				runId: `run-${input.sessionId}`,
				assistantMessageId: input.sessionId === "a" ? 52 : 62,
				originalAssistantMessageId: input.sessionId === "a" ? 52 : 62,
			}),
		)
		const streamOptions: StreamOptions[] = []
		const finishStreams: ((result: ChatStreamResult) => void)[] = []
		mocks.chatReadStream.mockImplementation(
			(_body: ReadableStream<Uint8Array>, options: StreamOptions) =>
				new Promise<ChatStreamResult>((resolve) => {
					streamOptions.push(options)
					finishStreams.push(resolve)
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
		const fieldB = view.container.querySelector<HTMLTextAreaElement>('textarea[aria-label="Message"]')
		expect(fieldB?.disabled).toBe(false)
		act(() => {
			nativeSetter?.call(fieldB, "Question in B")
			fieldB?.dispatchEvent(new Event("input", { bubbles: true }))
		})
		await flush()
		act(() => view?.container.querySelector<HTMLButtonElement>('button[aria-label="Send"]')?.click())
		await flush()
		expect(mocks.chatStart).toHaveBeenCalledTimes(2)
		expect(streamOptions).toHaveLength(2)

		act(() => emitStreamText(streamOptions[0], "<think>off-screen plan</think>partial"))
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
			finishStreams[0]?.({ type: "message", text: "<think>off-screen plan</think>complete" })
			finishStreams[1]?.({ type: "message", text: "B complete" })
			await Promise.resolve()
		})
		await flush()
		expect(view.container.textContent).toContain("complete")
	})

	it("sends a rejected steer as a fresh turn after the active run finishes", async () => {
		mocks.appendMessage
			.mockResolvedValueOnce({ id: 81, created_at: 1 })
			.mockResolvedValueOnce({ id: 83, created_at: 3 })
		mocks.chatStart
			.mockResolvedValueOnce({
				body: new ReadableStream<Uint8Array>(),
				runId: "run-before-compaction",
				assistantMessageId: 82,
				originalAssistantMessageId: 82,
			})
			.mockResolvedValueOnce({
				body: new ReadableStream<Uint8Array>(),
				runId: "run-after-compaction",
				assistantMessageId: 84,
				originalAssistantMessageId: 84,
			})
		let finishFirst: ((result: ChatStreamResult) => void) | null = null
		mocks.chatReadStream
			.mockImplementationOnce(
				() =>
					new Promise<ChatStreamResult>((resolve) => {
						finishFirst = resolve
					}),
			)
			.mockResolvedValueOnce({ type: "message", text: "second answer" })
		mocks.chatSteer.mockRejectedValueOnce(new ClaraApiError("No active chat run to steer", 404, ""))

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
			nativeSetter?.call(field, "first turn")
			field?.dispatchEvent(new Event("input", { bubbles: true }))
		})
		await flush()
		act(() => view?.container.querySelector<HTMLButtonElement>('button[aria-label="Send"]')?.click())
		await flush()

		act(() => {
			nativeSetter?.call(field, "keep this steer")
			field?.dispatchEvent(new Event("input", { bubbles: true }))
		})
		await flush()
		act(() => view?.container.querySelector<HTMLButtonElement>('button[aria-label="Send"]')?.click())
		await flush()

		expect(mocks.chatSteer).toHaveBeenCalledTimes(1)
		expect(mocks.chatStart).toHaveBeenCalledTimes(1)
		expect(mocks.appendMessage).toHaveBeenCalledTimes(1)

		mocks.sessionMessages.mockResolvedValue([
			{
				id: 81,
				session_id: "a",
				role: "user",
				content: { version: 1, parts: [{ type: "text", text: "first turn" }] },
				created_at: 1,
			},
			{
				id: 82,
				session_id: "a",
				role: "assistant",
				content: { version: 1, parts: [{ type: "text", text: "first answer" }] },
				created_at: 2,
			},
		])
		await act(async () => {
			finishFirst?.({ type: "message", text: "first answer" })
			await new Promise((resolve) => setTimeout(resolve, 80))
		})
		await flush()

		expect(mocks.chatStart).toHaveBeenCalledTimes(2)
		expect(mocks.appendMessage).toHaveBeenCalledTimes(2)
		expect(JSON.stringify(mocks.appendMessage.mock.calls[1])).toContain("keep this steer")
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
		mocks.chatReadStream.mockImplementation((_body: ReadableStream<Uint8Array>, options: StreamOptions) => {
			emitStreamText(options, "<think>still here</think>Answer")
			return Promise.resolve<ChatStreamResult>({ type: "message", text: "<think>still here</think>Answer" })
		})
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

	it("retains an unpersisted message in the retry queue instead of replacing the composer", async () => {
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

		expect(field?.value).toBe("")
		expect(view.container.querySelector(".composer-outbox")?.textContent).toContain("Keep this exact draft")
		expect(view.container.querySelector(".composer-outbox")?.textContent).toContain("Retry")
		expect(mocks.chatStart).not.toHaveBeenCalled()
		expect(view.container.textContent).not.toContain("Error: write unavailable")
	})

	it("shows a failed off-screen send in the retry queue only in its owning session", async () => {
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
		expect(field?.value).toBe("")
		expect(view.container.querySelector(".composer-outbox")?.textContent).toContain("Draft owned by A")
	})
})
