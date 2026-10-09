// @vitest-environment jsdom
import {
	readChatStream,
	textContent,
	type ChatStreamResult,
	type SessionRow,
	type QueuedChatMessage,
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
	enqueue: vi.fn(),
	queue: vi.fn(),
	retry: vi.fn(),
	read: vi.fn(),
	reconnect: vi.fn(),
	stop: vi.fn(),
}))
vi.mock("@/client", () => ({
	clara: {
		audio: { focusVoice: () => Promise.resolve({ accepted: true }) },
		sessions: {
			list: mocks.sessionsList,
			create: mocks.sessionCreate,
			messages: mocks.sessionMessages,
			contextSummaries: mocks.contextSummaries,
			reactions: () => Promise.resolve({}),
		},
		settings: { get: () => Promise.resolve({ defaultModel: "" }) },
		health: { get: () => Promise.resolve({ llm: { models: [] } }) },
		skills: { list: () => Promise.resolve([]) },
		chat: {
			enqueue: mocks.enqueue,
			queue: mocks.queue,
			retryQueued: mocks.retry,
			reconnect: mocks.reconnect,
			stop: mocks.stop,
			readStream: mocks.read,
		},
		assets: { url: (id: string) => `/assets/${id}` },
	},
}))
type StreamOptions = NonNullable<Parameters<typeof readChatStream>[1]>
function session(id: string, locked = false): SessionRow {
	return { id, name: id, agent_id: null, locked } as SessionRow
}
function queued(status: QueuedChatMessage["status"] = "queued"): QueuedChatMessage {
	return {
		id: 1,
		requestId: "saved",
		sessionId: "a",
		content: textContent("Saved pending message"),
		status,
		messageId: null,
		runId: null,
		phase: null,
		error: status === "failed" ? "Model unavailable" : null,
		createdAt: 1,
	}
}
function stream(id = "a") {
	return {
		body: new ReadableStream<Uint8Array>(),
		runId: `run-${id}`,
		assistantMessageId: id === "a" ? 2 : 4,
		originalAssistantMessageId: id === "a" ? 2 : 4,
	}
}
function SwitchableChat() {
	const sessions = useSessions()
	return (
		<>
			<button onClick={() => sessions.selectSession("a")}>A</button>
			<button onClick={() => sessions.selectSession("b")}>B</button>
			<ChatScreen />
		</>
	)
}
async function flush() {
	await act(async () => {
		await new Promise((resolve) => setTimeout(resolve, 35))
	})
}
let view: RenderResult
async function mount(switchable = false) {
	const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
	view = await renderUi(
		<QueryClientProvider client={client}>
			<SessionProvider>{switchable ? <SwitchableChat /> : <ChatScreen />}</SessionProvider>
		</QueryClientProvider>,
	)
	await flush()
	return view
}
function type(text: string) {
	const field = view.container.querySelector<HTMLTextAreaElement>('textarea[aria-label="Message"]')!
	// eslint-disable-next-line @typescript-eslint/unbound-method -- native setter drives React's input event
	const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")?.set
	act(() => {
		setter?.call(field, text)
		field.dispatchEvent(new Event("input", { bubbles: true }))
	})
}
function send() {
	act(() => view.container.querySelector<HTMLButtonElement>('button[aria-label="Send"]')!.click())
}
function text() {
	return view.container.querySelector<HTMLTextAreaElement>('textarea[aria-label="Message"]')!.value
}

beforeEach(() => {
	vi.resetAllMocks()
	window.localStorage.clear()
	mocks.sessionsList.mockResolvedValue([session("a")])
	mocks.sessionMessages.mockResolvedValue([])
	mocks.contextSummaries.mockResolvedValue([])
	mocks.queue.mockResolvedValue({ messages: [] })
	mocks.enqueue.mockResolvedValue({ message: queued() })
	mocks.reconnect.mockResolvedValue(null)
	mocks.stop.mockResolvedValue(undefined)
})
afterEach(() => view?.unmount())

describe("chat/ChatScreen server queue", () => {
	it("can stop the server-owned run before its response stream connects", async () => {
		mocks.queue.mockResolvedValue({
			messages: [{ ...queued("running"), runId: "server-run", phase: "compacting" }],
		})
		mocks.reconnect.mockImplementation(
			() =>
				new Promise(() => {
					/* Connection is still pending. */
				}),
		)
		await mount()
		await flush()
		expect(view.container.querySelector(".composer-processing-status")?.textContent).toContain(
			"Compacting conversation...",
		)
		await act(async () => {
			view.container.querySelector<HTMLButtonElement>('button[aria-label="Stop"]')!.click()
			await Promise.resolve()
		})
		expect(mocks.stop).toHaveBeenCalledWith("a", "server-run")
	})
	it("follows streaming content only while the viewport remains near the bottom", () => {
		expect(isChatViewportNearBottom({ scrollHeight: 1000, scrollTop: 550, clientHeight: 400 })).toBe(false)
		expect(isChatViewportNearBottom({ scrollHeight: 1000, scrollTop: 570, clientHeight: 400 })).toBe(true)
	})
	it("renders the composer and persisted compacted-history divider", async () => {
		mocks.sessionMessages.mockResolvedValue([
			{ id: 10, session_id: "a", role: "user", content: textContent("older"), created_at: 1 },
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
		await mount()
		expect(view.container.querySelector('textarea[aria-label="Message"]')).toBeTruthy()
		expect(view.container.querySelector("details.context-summary-divider")?.textContent).toContain(
			"Earlier context summary",
		)
	})
	it("accepts rapid sends while a previous acknowledgement is pending and preserves later typing", async () => {
		let accept!: (result: { message: QueuedChatMessage }) => void
		mocks.enqueue.mockImplementationOnce(
			() =>
				new Promise((resolve) => {
					accept = resolve
				}),
		)
		await mount()
		type("first")
		send()
		await flush()
		type("second")
		send()
		type("unfinished draft")
		await flush()
		expect(mocks.enqueue).toHaveBeenCalledTimes(1)
		expect(view.container.querySelector<HTMLButtonElement>('button[aria-label="Send"]')?.disabled).toBe(false)
		await act(async () => {
			accept({ message: queued() })
			await Promise.resolve()
		})
		await flush()
		expect(mocks.enqueue).toHaveBeenCalledTimes(2)
		expect(mocks.enqueue.mock.calls[0][0]).toMatchObject({ sessionId: "a", content: textContent("first") })
		expect(mocks.enqueue.mock.calls[1][0]).toMatchObject({ sessionId: "a", content: textContent("second") })
		expect(text()).toBe("unfinished draft")
	})
	it("does not enqueue the same composer payload twice on a double click", async () => {
		await mount()
		type("once")
		act(() => {
			view.container.querySelector<HTMLButtonElement>('button[aria-label="Send"]')?.click()
			view.container.querySelector<HTMLButtonElement>('button[aria-label="Send"]')?.click()
		})
		await flush()
		expect(mocks.enqueue).toHaveBeenCalledOnce()
	})
	it("loads the server queue again after remount without resubmitting pending messages", async () => {
		mocks.queue.mockResolvedValue({ messages: [queued()] })
		await mount()
		expect(view.container.querySelector(".composer-outbox")?.textContent).toContain("Saved pending message")
		view.unmount()
		await mount()
		expect(view.container.querySelector(".composer-outbox")?.textContent).toContain("Saved pending message")
		expect(mocks.enqueue).not.toHaveBeenCalled()
	})
	it("retries a server-owned failure by queue id without replacing a newer draft", async () => {
		mocks.queue.mockResolvedValue({ messages: [queued("failed")] })
		mocks.retry.mockResolvedValue({ ok: true })
		await mount()
		type("new draft")
		act(() =>
			[...view.container.querySelectorAll("button")].find((button) => button.textContent === "Retry")?.click(),
		)
		await flush()
		expect(mocks.retry).toHaveBeenCalledWith("a", 1)
		expect(mocks.enqueue).not.toHaveBeenCalled()
		expect(text()).toBe("new draft")
	})
	it("retains the same request id when retrying a lost acknowledgement", async () => {
		mocks.enqueue.mockRejectedValueOnce(new Error("NetworkError"))
		await mount()
		type("keep me")
		send()
		await flush()
		type("new draft")
		act(() =>
			[...view.container.querySelectorAll("button")].find((button) => button.textContent === "Retry")?.click(),
		)
		await flush()
		expect(mocks.enqueue).toHaveBeenCalledTimes(2)
		expect(mocks.enqueue.mock.calls[1][0]).toEqual(mocks.enqueue.mock.calls[0][0])
		expect(text()).toBe("new draft")
	})
	it("allows writing and durably queuing in a locked conversation without reading its transcript", async () => {
		mocks.sessionsList.mockResolvedValue([session("a", true)])
		await mount()
		type("after unlocking")
		send()
		await flush()
		expect(mocks.enqueue).toHaveBeenCalledWith(
			expect.objectContaining({ sessionId: "a", content: textContent("after unlocking") }),
		)
		expect(mocks.sessionMessages).not.toHaveBeenCalled()
	})
	it("keeps an active stream's thinking visible while further messages are queued", async () => {
		let options!: StreamOptions
		mocks.reconnect.mockResolvedValueOnce(stream())
		mocks.read.mockImplementation((_body: unknown, next: StreamOptions) => {
			options = next
			return new Promise(() => {
				/* active server stream */
			})
		})
		await mount()
		act(() => {
			options.onContent?.(textContent("<think>still planning</think>"))
		})
		await flush()
		expect(
			[...view.container.querySelectorAll("details")].find((node) => node.textContent?.includes("still planning"))
				?.open,
		).toBe(true)
		type("next request")
		send()
		await flush()
		expect(mocks.enqueue).toHaveBeenCalledOnce()
		expect(view.container.textContent).toContain("still planning")
	})
	it("keeps streams alive in two conversations when the user switches chats", async () => {
		mocks.sessionsList.mockResolvedValue([session("a"), session("b")])
		const connected = new Set<string>()
		const options: StreamOptions[] = []
		mocks.reconnect.mockImplementation((id: string) => {
			if (connected.has(id)) return Promise.resolve(null)
			connected.add(id)
			return Promise.resolve(stream(id))
		})
		mocks.read.mockImplementation((_body: unknown, next: StreamOptions) => {
			options.push(next)
			return new Promise(() => {
				/* active server stream */
			})
		})
		await mount(true)
		act(() => [...view.container.querySelectorAll("button")].find((button) => button.textContent === "B")?.click())
		await flush()
		expect(options).toHaveLength(2)
		act(() => {
			options[0].onContent?.(textContent("off-screen response"))
			;[...view.container.querySelectorAll("button")].find((button) => button.textContent === "A")?.click()
		})
		await flush()
		expect(view.container.textContent).toContain("off-screen response")
	})
	it("resumes the same server stream after a NetworkError with its event cursor", async () => {
		mocks.reconnect.mockResolvedValue(stream())
		mocks.read
			.mockImplementationOnce((_body: unknown, options: StreamOptions) => {
				options.onContent?.(textContent("Partial"))
				options.onEventIndex?.(4)
				return Promise.reject(new Error("NetworkError"))
			})
			.mockImplementationOnce((_body: unknown, options: StreamOptions) => {
				expect(options.initialContent).toEqual(textContent("Partial"))
				options.onContent?.(textContent("Partial done"))
				return new Promise<ChatStreamResult>(() => {
					/* resumed server stream */
				})
			})
		await mount()
		await act(async () => {
			await new Promise((resolve) => setTimeout(resolve, 350))
		})
		expect(mocks.reconnect).toHaveBeenCalledWith("a", expect.any(AbortSignal), {
			runId: "run-a",
			afterEventIndex: 4,
			allowRecent: false,
		})
		expect(view.container.textContent).toContain("Partial done")
	})
})

it("keeps the complete streamed response when transcript reconciliation fails", async () => {
	let finish!: (result: ChatStreamResult) => void
	mocks.reconnect.mockResolvedValueOnce(stream())
	mocks.read.mockImplementation((_body: unknown, options: StreamOptions) => {
		options.onContent?.(textContent("<think>preserved plan</think>Preserved answer"))
		return new Promise<ChatStreamResult>((resolve) => {
			finish = resolve
		})
	})
	const error = vi.spyOn(console, "error").mockImplementation(() => {
		/* Expected reconciliation failure. */
	})
	try {
		await mount()
		mocks.sessionMessages.mockRejectedValue(new Error("temporary fetch failure"))
		await act(async () => {
			finish({ type: "message", content: textContent("<think>preserved plan</think>Preserved answer") })
			await Promise.resolve()
		})
		await flush()
		expect(error).toHaveBeenCalledWith("Chat transcript refresh failed:", expect.any(Error))
		expect(view.container.textContent).toContain("Preserved answer")
		expect(view.container.textContent).toContain("preserved plan")
	} finally {
		error.mockRestore()
	}
})

it("does not require the browser's history request to finish before durably submitting a message", async () => {
	mocks.sessionMessages.mockImplementation(
		() =>
			new Promise(() => {
				/* history still loading */
			}),
	)
	await mount()
	type("send while history loads")
	send()
	await flush()
	expect(mocks.enqueue).toHaveBeenCalledWith(
		expect.objectContaining({ content: textContent("send while history loads") }),
	)
})
