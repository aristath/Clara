// @vitest-environment jsdom
import {
	ClaraApiError,
	readChatStream,
	textContent,
	type ChatStreamResult,
	type SessionRow,
	type QueuedChatMessage,
} from "@clara/shared"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, useState, type ReactNode } from "react"
import { SetHeaderActionsProvider } from "@/shell/header-actions"
import { renderUi, type RenderResult } from "@/test/render"
import { ChatScreen, isChatViewportNearBottom } from "./ChatScreen"
import { SessionProvider, useSessions } from "./session-context"

const mocks = vi.hoisted(() => ({
	sessionsList: vi.fn(),
	sessionContext: vi.fn(),
	sessionPrepare: vi.fn(),
	sessionUpdate: vi.fn(),
	settingsGet: vi.fn(),
	sessionCreate: vi.fn(),
	sessionMessages: vi.fn(),
	start: vi.fn(),
	enqueue: vi.fn(),
	steer: vi.fn(),
	queue: vi.fn(),
	queueCompaction: vi.fn(),
	retry: vi.fn(),
	read: vi.fn(),
	reconnect: vi.fn(),
	stop: vi.fn(),
	activityOpen: vi.fn<(cursor: number, signal: AbortSignal) => Promise<ReadableStream<Uint8Array>>>(),
	clearMessages: vi.fn(),
	replaceMessages: vi.fn(),
	editAssistantMessage: vi.fn(),
}))
vi.mock("@/client", () => ({
	clara: {
		audio: { focusVoice: () => Promise.resolve({ accepted: true }) },
		sessions: {
			prepareRecall: mocks.sessionPrepare,
			list: mocks.sessionsList,
			context: mocks.sessionContext,
			update: mocks.sessionUpdate,
			create: mocks.sessionCreate,
			clearMessages: mocks.clearMessages,
			replaceMessages: mocks.replaceMessages,
			editAssistantMessage: mocks.editAssistantMessage,
			messages: mocks.sessionMessages,
			queueCompaction: mocks.queueCompaction,
			reactions: () => Promise.resolve({}),
		},
		settings: { get: mocks.settingsGet },
		health: { get: () => Promise.resolve({ llm: { models: [] } }) },
		skills: { list: () => Promise.resolve([]) },
		chat: {
			start: mocks.start,
			steer: mocks.steer,
			enqueue: mocks.enqueue,
			queue: mocks.queue,
			retryQueued: mocks.retry,
			reconnect: mocks.reconnect,
			stop: mocks.stop,
			readStream: mocks.read,
		},
		assets: { url: (id: string) => `/assets/${id}` },
		activity: { openStream: mocks.activityOpen },
	},
}))
vi.mock("@/live-client", () => ({
	live: {
		subscribeActivity: (callback: (event: import("@clara/shared").ActivityEnvelope) => void) => {
			const controller = new AbortController()
			void mocks
				.activityOpen(0, controller.signal)
				.then((body: ReadableStream<Uint8Array>) =>
					import("@clara/shared").then(({ readActivityStream }) =>
						readActivityStream(body, callback, { isActive: () => !controller.signal.aborted }),
					),
				)
				.catch(() => {
					/* Fixture subscription cancelled. */
				})
			return () => controller.abort()
		},
		subscribeReset: () => () => {
			/* No physical transport in this component fixture. */
		},
		subscribeLevel: () => () => {
			/* No physical transport in this component fixture. */
		},
		subscribeStatus: () => () => {
			/* No physical transport in this component fixture. */
		},
		getStatus: () => "live",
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
function HeaderChat() {
	const [actions, setActions] = useState<ReactNode>(null)
	return (
		<SetHeaderActionsProvider value={setActions}>
			<header>{actions}</header>
			<SwitchableChat />
		</SetHeaderActionsProvider>
	)
}
async function mount(switchable = false, header = false) {
	const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
	view = await renderUi(
		<QueryClientProvider client={client}>
			<SessionProvider>
				{header ? <HeaderChat /> : switchable ? <SwitchableChat /> : <ChatScreen />}
			</SessionProvider>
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
	mocks.sessionPrepare.mockResolvedValue({ ok: true })
	window.localStorage.clear()
	mocks.sessionsList.mockResolvedValue([session("a")])
	mocks.settingsGet.mockResolvedValue({ defaultModel: "" })
	mocks.sessionMessages.mockResolvedValue([])
	mocks.queue.mockResolvedValue({ messages: [] })
	mocks.queueCompaction.mockResolvedValue({ queued: true })
	mocks.enqueue.mockResolvedValue({ message: queued() })
	mocks.steer.mockRejectedValue(new ClaraApiError("No active chat run to steer", 404, ""))
	mocks.reconnect.mockResolvedValue(null)
	mocks.stop.mockResolvedValue(undefined)
	mocks.activityOpen.mockImplementation(
		() =>
			new Promise(() => {
				/* Activity stays open until unmount. */
			}),
	)
	mocks.clearMessages.mockResolvedValue(undefined)
})
afterEach(() => view?.unmount())

function pending<T>() {
	let resolve!: (value: T) => void
	const promise = new Promise<T>((done) => {
		resolve = done
	})
	return { promise, resolve }
}
function stored(id: number, role: "user" | "assistant", text: string) {
	return { id, session_id: "a", role, content: textContent(text), created_at: id }
}
function activitySource() {
	let controller!: ReadableStreamDefaultController<Uint8Array>
	const body = new ReadableStream<Uint8Array>({
		start(next) {
			controller = next
		},
	})
	mocks.activityOpen.mockImplementation((_cursor: number, signal: AbortSignal) => {
		signal.addEventListener("abort", () => controller.close(), { once: true })
		return Promise.resolve(body)
	})
	let seq = 0
	return (type: string, event: Record<string, unknown>) =>
		controller.enqueue(
			new TextEncoder().encode(
				`data: ${JSON.stringify({ seq: ++seq, ts: new Date().toISOString(), type, event })}\n\n`,
			),
		)
}

describe("web transcript window", () => {
	it("keeps expanded history while typing and resets to ten when switching sessions", async () => {
		mocks.sessionsList.mockResolvedValue([session("a"), session("b")])
		mocks.sessionMessages.mockImplementation((id: string) =>
			Promise.resolve(
				Array.from({ length: 25 }, (_, index) => ({
					...stored(index + 1, index % 2 ? "assistant" : "user", `${id} message ${index + 1}.`),
					session_id: id,
				})),
			),
		)
		await mount(true)
		const rows = () => view.container.querySelectorAll(".chat-message")
		const button = (label: string) =>
			[...view.container.querySelectorAll<HTMLButtonElement>("button")].find(
				(item) => item.textContent?.trim() === label,
			)!
		expect(rows()).toHaveLength(10)
		expect(view.container.textContent).toContain("a message 16.")
		expect(view.container.textContent).not.toContain("a message 1.")
		const reads = mocks.sessionMessages.mock.calls.length
		act(() => button("Load more").click())
		expect(rows()).toHaveLength(20)
		type("A draft while reading earlier messages")
		expect(rows()).toHaveLength(20)
		expect(mocks.sessionMessages).toHaveBeenCalledTimes(reads)
		act(() => button("B").click())
		await flush()
		expect(rows()).toHaveLength(10)
		expect(view.container.textContent).toContain("b message 16.")
		act(() => button("A").click())
		await flush()
		expect(rows()).toHaveLength(10)
		expect(view.container.textContent).toContain("a message 16.")
	})
})

describe("chat/ChatScreen transcript continuity", () => {
	it("shows a sent bubble before acknowledgement and never marks the old reply as streaming", async () => {
		mocks.sessionMessages.mockResolvedValue([stored(1, "user", "old request"), stored(2, "assistant", "old reply")])
		const acknowledgement = pending<{ message: QueuedChatMessage }>()
		const connection = pending<ReturnType<typeof stream>>()
		mocks.enqueue.mockImplementation(() => acknowledgement.promise)
		await mount()
		type("new request")
		send()
		await flush()
		expect(view.container.querySelectorAll(".chat-message.user")).toHaveLength(2)
		expect(view.container.querySelector(".chat-message-stack")?.textContent).toContain("new request")
		expect(view.container.querySelector(".chat-message-queued")?.textContent).toBe("sending")
		mocks.queue.mockResolvedValue({
			messages: [
				{
					...queued("running"),
					content: textContent("new request"),
					messageId: 3,
					requestId: (mocks.enqueue.mock.calls[0][0] as { requestId: string }).requestId,
					runId: "run-a",
					phase: "preparing",
				},
			],
		})
		mocks.reconnect.mockImplementation(() => connection.promise)
		await act(async () => {
			acknowledgement.resolve({ message: { ...queued("running"), messageId: 3 } })
			await Promise.resolve()
		})
		await flush()
		expect(view.container.querySelector(".chat-message.assistant .mantine-Loader-root")).toBeNull()
		expect(view.container.querySelector(".chat-message-stack")?.textContent).toContain("new request")
	})

	it("shows an out-of-band retry indicator while replacing failed response content", async () => {
		let options!: StreamOptions
		mocks.reconnect.mockResolvedValueOnce(stream())
		mocks.read.mockImplementation((_body: unknown, next: StreamOptions) => {
			options = next
			return new Promise(() => {
				/* Keep the retrying stream active for the assertion. */
			})
		})
		await mount()
		act(() => options.onContent?.(textContent("Failed provisional output")))
		act(() => {
			options.onContent?.(textContent(""))
			options.onRetry?.(3)
		})
		expect(view.container.textContent).toContain("Retrying · attempt 4")
		expect(view.container.querySelector(".chat-message-stack")?.textContent).not.toContain(
			"Failed provisional output",
		)
	})
	it("keeps the active activity summary processing while an accepted instruction awaits delivery", async () => {
		let options!: StreamOptions
		mocks.reconnect.mockResolvedValueOnce(stream())
		mocks.read.mockImplementation((_body: unknown, next: StreamOptions) => {
			options = next
			return new Promise(() => {
				/* Controlled response stays open until the test ends. */
			})
		})
		mocks.steer.mockResolvedValue({ messageId: 5 })
		await mount()
		act(() => options.onContent?.(textContent("<think>still working")))
		type("change direction")
		send()
		await flush()
		expect(view.container.querySelector<HTMLDetailsElement>(".activity-group")?.open).toBe(false)
		expect(view.container.querySelector(".activity-group")?.getAttribute("aria-busy")).toBe("true")
		expect(view.container.querySelector(".chat-message.user .chat-message-queued")?.textContent).toBe("queued")
		act(() => {
			options.onSteer?.({ type: "steer", deliveredIds: [5], assistantMessageId: 6 })
			options.onContent?.(textContent("<think>following instruction"))
		})
		await flush()
		expect(view.container.querySelector(".chat-message.user .chat-message-queued")).toBeNull()
		expect(
			[...view.container.querySelectorAll<HTMLDetailsElement>(".activity-group")]
				.at(-1)
				?.getAttribute("aria-busy"),
		).toBe("true")
	})

	it("merges history arriving after a live connection without losing either history or reasoning", async () => {
		const history = pending<ReturnType<typeof stored>[]>()
		mocks.sessionMessages.mockImplementation(() => history.promise)
		mocks.reconnect.mockResolvedValueOnce(stream())
		mocks.read.mockImplementation((_body: unknown, options: StreamOptions) => {
			options.onContent?.(textContent("<think>live reasoning"))
			return new Promise(() => {
				/* Controlled response stays open until the test ends. */
			})
		})
		await mount()
		await act(async () => {
			history.resolve([stored(1, "user", "original request"), stored(2, "assistant", "<think>live")])
			await Promise.resolve()
		})
		await flush()
		expect(view.container.querySelector(".chat-message.user")?.textContent).toContain("original request")
		expect(view.container.querySelector(".chat-message.assistant")?.textContent).toContain("live reasoning")
	})

	it("preserves an active row when an earlier focus refresh finishes late", async () => {
		mocks.sessionMessages.mockResolvedValue([stored(1, "user", "request")])
		await mount()
		const history = pending<ReturnType<typeof stored>[]>()
		let options!: StreamOptions
		mocks.sessionMessages.mockImplementation(() => history.promise)
		mocks.reconnect.mockResolvedValueOnce(stream())
		mocks.read.mockImplementation((_body: unknown, next: StreamOptions) => {
			options = next
			return new Promise(() => {
				/* Controlled response stays open until the test ends. */
			})
		})
		act(() => {
			window.dispatchEvent(new Event("focus"))
		})
		await flush()
		act(() => options.onContent?.(textContent("<think>first live tokens")))
		await act(async () => {
			history.resolve([stored(1, "user", "request")])
			await Promise.resolve()
		})
		act(() => options.onContent?.(textContent("<think>first live tokens and later tokens")))
		await flush()
		expect(view.container.querySelector(".chat-message.assistant")?.textContent).toContain("and later tokens")
	})

	it("updates an older background result through activity while preserving current reasoning", async () => {
		const activity = activitySource()
		let history = [stored(1, "user", "request"), stored(2, "assistant", "older step")]
		mocks.sessionMessages.mockImplementation(() => Promise.resolve(history))
		await mount()
		let options!: StreamOptions
		mocks.reconnect.mockResolvedValueOnce({ ...stream(), assistantMessageId: 3, originalAssistantMessageId: 3 })
		mocks.read.mockImplementation((_body: unknown, next: StreamOptions) => {
			options = next
			return new Promise(() => {
				/* Controlled response stays open until the test ends. */
			})
		})
		act(() => {
			window.dispatchEvent(new Event("focus"))
		})
		await flush()
		act(() => options.onContent?.(textContent("<think>current reasoning")))
		history = [history[0], stored(2, "assistant", "older step: finished background asset")]
		act(() => activity("chat.message.updated", { sessionId: "a", runId: "old-run", messageId: 2 }))
		await flush()
		expect(view.container.querySelector(".chat-message-stack")?.textContent).toContain("finished background asset")
		expect(view.container.querySelector(".chat-message-stack")?.textContent).toContain("current reasoning")
	})

	it("does not mark a delivered instruction queued when acknowledgement arrives after the handoff", async () => {
		let options!: StreamOptions
		const acknowledgement = pending<{ messageId: number }>()
		mocks.reconnect.mockResolvedValueOnce(stream())
		mocks.read.mockImplementation((_body: unknown, next: StreamOptions) => {
			options = next
			return new Promise(() => {
				/* Controlled response stays open until the test ends. */
			})
		})
		mocks.steer.mockImplementation(() => acknowledgement.promise)
		await mount()
		act(() => options.onContent?.(textContent("<think>first step")))
		type("steer once")
		send()
		await flush()
		act(() => {
			options.onSteer?.({ type: "steer", deliveredIds: [5], assistantMessageId: 6 })
			options.onContent?.(textContent("<think>next step"))
		})
		await act(async () => {
			acknowledgement.resolve({ messageId: 5 })
			await Promise.resolve()
		})
		await flush()
		expect(view.container.querySelectorAll(".chat-message.user")).toHaveLength(1)
		expect(view.container.querySelector(".chat-message.user .chat-message-queued")).toBeNull()
		expect(view.container.querySelector(".chat-message-stack")?.textContent).toContain("next step")
	})

	it("reconciles a completed queue receipt without duplicating an optimistic message", async () => {
		mocks.enqueue.mockImplementation((input: { requestId: string }) => {
			mocks.sessionMessages.mockResolvedValue([
				{ ...stored(5, "user", "same text"), request_id: input.requestId },
			])
			return Promise.resolve({ message: queued() })
		})
		await mount()
		type("same text")
		send()
		await flush()
		expect(view.container.querySelectorAll(".chat-message.user")).toHaveLength(1)
		expect(view.container.querySelector(".chat-message-queued")).toBeNull()
	})

	it("does not restore a cleared conversation when an earlier refresh finishes", async () => {
		mocks.sessionMessages.mockResolvedValue([stored(1, "user", "old history"), stored(2, "assistant", "old reply")])
		await mount()
		const history = pending<ReturnType<typeof stored>[]>()
		mocks.sessionMessages.mockImplementation(() => history.promise)
		act(() => {
			window.dispatchEvent(new Event("focus"))
		})
		await flush()
		mocks.clearMessages.mockImplementation(() => {
			mocks.sessionMessages.mockResolvedValue([])
			return Promise.resolve()
		})
		type("/clear")
		send()
		await flush()
		await act(async () => {
			history.resolve([stored(1, "user", "old history"), stored(2, "assistant", "old reply")])
			await Promise.resolve()
		})
		await flush()
		expect(mocks.clearMessages).toHaveBeenCalledWith("a")
		expect(view.container.querySelectorAll(".chat-message")).toHaveLength(0)
	})

	it("shows the first message while a new conversation is being created", async () => {
		mocks.sessionsList.mockResolvedValue([])
		const acknowledgement = pending<{ message: QueuedChatMessage }>()
		mocks.enqueue.mockImplementation(() => acknowledgement.promise)
		await mount()
		type("first request")
		send()
		await flush()
		expect(view.container.querySelector(".chat-message.user")?.textContent).toContain("first request")
		const requestId = (mocks.enqueue.mock.calls[0][0] as { requestId: string }).requestId
		mocks.sessionsList.mockResolvedValue([session("new")])
		mocks.sessionMessages.mockResolvedValue([
			{ ...stored(1, "user", "first request"), session_id: "new", request_id: requestId },
		])
		await act(async () => {
			acknowledgement.resolve({ message: { ...queued(), sessionId: "new", messageId: 1, requestId } })
			await Promise.resolve()
		})
		await flush()
		expect(view.container.querySelectorAll(".chat-message.user")).toHaveLength(1)
		expect(view.container.querySelector(".chat-message.user")?.textContent).toContain("first request")
	})

	it("shows preparation for a background continuation without a visible queued user message", async () => {
		mocks.queue.mockResolvedValue({
			messages: [],
			run: { id: "background-run", assistantMessageId: 2, phase: "preparing" },
			pendingSteerIds: [],
		})
		mocks.reconnect.mockImplementation(
			() =>
				new Promise(() => {
					/* Stream connection still pending. */
				}),
		)
		await mount()
		await expect
			.poll(() => view.container.querySelector(".composer-processing-status")?.textContent)
			.toContain("Preparing response...")
	})

	it("does not leave a retried receipt queued after the server has already delivered it", async () => {
		mocks.steer.mockResolvedValue({ messageId: 5, queued: false })
		await mount()
		type("already delivered request")
		send()
		await flush()
		expect(view.container.querySelector(".chat-message.user .chat-message-queued")).toBeNull()
	})
})

describe("chat/ChatScreen server queue", () => {
	it("steers text into an active run instead of queueing another turn", async () => {
		mocks.steer.mockImplementation(() => {
			mocks.sessionMessages.mockResolvedValue([
				{ id: 5, session_id: "a", role: "user", content: textContent("Change direction"), created_at: 1 },
			])
			return Promise.resolve({ messageId: 5 })
		})
		await mount()
		type("Change direction")
		send()
		await flush()
		expect(mocks.steer).toHaveBeenCalledWith("a", textContent("Change direction"), undefined, expect.any(String))
		expect(mocks.enqueue).not.toHaveBeenCalled()
		expect(view.container.textContent).toContain("Change direction")
	})
	it("falls back to the durable queue with the same receipt when the run has finished", async () => {
		await mount()
		type("Next request")
		send()
		await flush()
		expect(mocks.enqueue).toHaveBeenCalledWith(
			expect.objectContaining({
				requestId: mocks.steer.mock.calls[0][3] as string,
				content: textContent("Next request"),
			}),
		)
	})
	it("retries an unacknowledged steer with the same receipt without queueing it", async () => {
		mocks.steer.mockRejectedValueOnce(new Error("Connection lost")).mockResolvedValue({ messageId: 5 })
		await mount()
		type("Once only")
		send()
		await flush()
		act(() =>
			[...view.container.querySelectorAll("button")].find((button) => button.textContent === "Retry")?.click(),
		)
		await flush()
		expect(mocks.steer).toHaveBeenCalledTimes(2)
		expect(mocks.steer.mock.calls[1][3]).toBe(mocks.steer.mock.calls[0][3])
		expect(mocks.enqueue).not.toHaveBeenCalled()
	})
	it("can stop the server-owned run before its response stream connects", async () => {
		mocks.queue.mockResolvedValue({
			messages: [{ ...queued("running"), runId: "server-run", phase: "preparing" }],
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
			"Preparing response...",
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
	it("renders the composer and persisted original history", async () => {
		mocks.sessionMessages.mockResolvedValue([
			{ id: 10, session_id: "a", role: "user", content: textContent("older"), created_at: 1 },
		])
		await mount()
		expect(view.container.querySelector('textarea[aria-label="Message"]')).toBeTruthy()
		expect(view.container.textContent).toContain("older")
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
		expect(view.container.querySelector(".chat-message.user")?.textContent).toContain("Saved pending message")
		view.unmount()
		await mount()
		expect(view.container.querySelector(".chat-message.user")?.textContent).toContain("Saved pending message")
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
	it("keeps an active stream's thinking available in a processing disclosure while further messages are queued", async () => {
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
		const group = [...view.container.querySelectorAll<HTMLDetailsElement>(".activity-group")].find((node) =>
			node.textContent?.includes("still planning"),
		)!
		expect(group.open).toBe(false)
		expect(group.getAttribute("aria-busy")).toBe("true")
		group.open = true

		type("next request")
		send()
		await flush()
		expect(mocks.enqueue).toHaveBeenCalledOnce()
		expect(view.container.textContent).toContain("still planning")
		expect(group.open).toBe(true)
		expect(group.getAttribute("aria-busy")).toBe("true")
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
	it("recovers a silent open connection through the real reader without restarting or duplicating the reply", async () => {
		const encoder = new TextEncoder(),
			cancel = vi.fn()
		const body = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(encoder.encode('{"type":"text","text":"Partial","eventIndex":0}\n'))
			},
			cancel,
		})
		const resumed = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(
					encoder.encode(
						'{"type":"text","text":"Partial","eventIndex":0}\n{"type":"text","text":" done","eventIndex":1}\n{"type":"stream_end"}\n',
					),
				)
				controller.close()
			},
		})
		mocks.reconnect
			.mockResolvedValueOnce({ ...stream(), body, requiresEndEvent: true })
			.mockResolvedValueOnce({ ...stream(), body: resumed, requiresEndEvent: true })
		mocks.read.mockImplementation((body: ReadableStream<Uint8Array>, options: StreamOptions) =>
			readChatStream(body, { ...options, idleTimeoutMs: 25 }),
		)
		await mount()
		await act(async () => {
			await new Promise((resolve) => setTimeout(resolve, 350))
		})
		expect(mocks.reconnect).toHaveBeenCalledWith("a", expect.any(AbortSignal), {
			runId: "run-a",
			afterEventIndex: 0,
			allowRecent: false,
		})
		expect(view.container.textContent).toContain("Partial done")
		expect(view.container.textContent).not.toContain("PartialPartial")
		expect(cancel).toHaveBeenCalledOnce()
		expect(mocks.enqueue).not.toHaveBeenCalled()
		expect(mocks.stop).not.toHaveBeenCalled()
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

it("switches reasoning in the topbar for the selected chat and restores each chat's choice", async () => {
	let sessions = [session("a"), { ...session("b"), reasoning_effort: "medium" }]
	mocks.sessionsList.mockImplementation(() => Promise.resolve(sessions))
	mocks.sessionUpdate.mockImplementation((id: string, patch: Partial<SessionRow>) => {
		sessions = sessions.map((item) => (item.id === id ? { ...item, ...patch } : item))
		return Promise.resolve(sessions.find((item) => item.id === id))
	})
	await mount(false, true)
	const input = () => view.container.querySelector<HTMLInputElement>('input[aria-label="Reasoning level"]')!
	expect(input().value).toBe("xhigh")
	Object.defineProperty(window.HTMLElement.prototype, "scrollIntoView", {
		configurable: true,
		value: () => undefined,
	})
	act(() => input().click())
	await flush()
	const low = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find(
		(option) => option.textContent === "low",
	)
	expect(low).toBeDefined()
	act(() => low!.click())
	await flush()
	expect(mocks.sessionUpdate).toHaveBeenCalledWith("a", { reasoning_effort: "low" })
	expect(input().value).toBe("low")
	act(() => input().click())
	await flush()
	const off = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find(
		(option) => option.textContent === "off",
	)
	expect(off).toBeDefined()
	act(() => off!.click())
	await flush()
	expect(mocks.sessionUpdate).toHaveBeenCalledWith("a", { reasoning_effort: "off" })
	expect(input().value).toBe("off")
	act(() => [...view.container.querySelectorAll("button")].find((button) => button.textContent === "B")!.click())
	await flush()
	expect(input().value).toBe("medium")
	act(() => [...view.container.querySelectorAll("button")].find((button) => button.textContent === "A")!.click())
	await flush()
	expect(input().value).toBe("off")
})

it("uses configured effort names in the topbar and hides it when no levels are configured", async () => {
	mocks.settingsGet.mockResolvedValue({
		defaultModel: "",
		reasoningLevels: ["quick", "deep"],
		defaultReasoningEffort: "deep",
	})
	await mount(false, true)
	expect(view.container.querySelector<HTMLInputElement>('input[aria-label="Reasoning level"]')!.value).toBe("deep")
	view.unmount()
	mocks.settingsGet.mockResolvedValue({ defaultModel: "", reasoningLevels: [] })
	await mount(false, true)
	expect(view.container.querySelector('input[aria-label="Reasoning level"]')).toBeNull()
})

it("shows a repair error and blocks sending while other conversations remain usable", async () => {
	mocks.sessionsList.mockResolvedValue([
		{ ...session("a"), history_error: "Conversation a.md needs repair" },
		session("b"),
	])
	mocks.sessionMessages.mockImplementation((id) =>
		Promise.resolve(id === "b" ? [stored(4, "user", "Healthy conversation")] : []),
	)
	await mount(true)
	expect(view.container.textContent).toContain("Conversation a.md needs repair")
	expect(view.container.querySelector<HTMLButtonElement>('button[aria-label="Send"]')?.disabled).toBe(true)
	expect(mocks.sessionMessages).not.toHaveBeenCalledWith("a")
	act(() => {
		Array.from(view.container.querySelectorAll("button"))
			.find((button) => button.textContent === "B")!
			.click()
	})
	await flush()
	expect(view.container.textContent).toContain("Healthy conversation")
})

describe("assistant corrections", () => {
	function change(label: string, value: string) {
		const field = view.container.querySelector<HTMLTextAreaElement>(`[aria-label="${label}"]`)!
		// eslint-disable-next-line @typescript-eslint/unbound-method -- native setter drives React input state
		const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")?.set
		act(() => {
			setter?.call(field, value)
			field.dispatchEvent(new Event("input", { bubbles: true }))
		})
	}
	function saveCorrection() {
		act(() =>
			[...view.container.querySelectorAll<HTMLButtonElement>("button")]
				.find((button) => button.textContent === "Save correction")!
				.click(),
		)
	}
	it("saves both fields in place and preserves later turns without sending another prompt", async () => {
		const rows = [
			stored(1, "user", "question"),
			stored(2, "assistant", "<think>wrong</think>hallucination"),
			stored(3, "user", "later question"),
		]
		mocks.sessionMessages.mockResolvedValue(rows)
		mocks.editAssistantMessage.mockImplementation(() => {
			const messages = [rows[0], { ...rows[1], content: textContent("<think>fixed</think>correction") }, rows[2]]
			mocks.sessionMessages.mockResolvedValue(messages)
			return Promise.resolve({ ok: true, messages, reactions: {} })
		})
		await mount()
		act(() => view.container.querySelector<HTMLElement>(".chat-message.assistant .chat-message-content")!.click())
		act(() => view.container.querySelector<HTMLButtonElement>('[aria-label="Edit response and thinking"]')!.click())
		change("Edit thinking 1", "fixed")
		change("Edit response 2", "correction")
		saveCorrection()
		await flush()
		expect(mocks.editAssistantMessage).toHaveBeenCalledWith(
			"a",
			2,
			[
				{
					partIndex: 0,
					expectedText: "<think>wrong</think>hallucination",
					text: "<think>fixed</think>correction",
				},
			],
			expect.any(AbortSignal),
		)
		expect(view.container.querySelector('[aria-label="Edit thinking 1"]')).toBeNull()
		expect(view.container.textContent).toContain("correction")
		expect(view.container.textContent).toContain("later question")
		expect(view.container.textContent).not.toContain("hallucination")
		expect(mocks.enqueue).not.toHaveBeenCalled()
		expect(mocks.replaceMessages).not.toHaveBeenCalled()
	})
	it("retains the correction draft after a conflict", async () => {
		mocks.sessionMessages.mockResolvedValue([stored(2, "assistant", "original")])
		mocks.editAssistantMessage.mockRejectedValue(new ClaraApiError("Response changed", 409, ""))
		await mount()
		act(() => view.container.querySelector<HTMLElement>(".chat-message.assistant .chat-message-content")!.click())
		act(() => view.container.querySelector<HTMLButtonElement>('[aria-label="Edit response and thinking"]')!.click())
		change("Edit response 1", "my correction")
		saveCorrection()
		await flush()
		expect(view.container.querySelector<HTMLTextAreaElement>('[aria-label="Edit response 1"]')?.value).toBe(
			"my correction",
		)
		expect(
			[...view.container.querySelectorAll<HTMLButtonElement>("button")].find(
				(button) => button.textContent === "Save correction",
			)?.disabled,
		).toBe(false)
	})
})

describe("chat history actions", () => {
	const history = () => [
		stored(1, "user", "Earlier question"),
		stored(2, "assistant", "Earlier answer"),
		stored(3, "user", "Selected question"),
		stored(4, "assistant", "Later answer"),
	]
	function click(label: string) {
		act(() =>
			[...view.container.querySelectorAll<HTMLButtonElement>("button")]
				.find((button) => button.textContent?.trim() === label)
				?.click(),
		)
	}
	function editSelected() {
		act(() => view.container.querySelectorAll<HTMLElement>(".chat-message.user .chat-message-content")[1].click())
		act(() => view.container.querySelector<HTMLButtonElement>('button[aria-label="Edit and resend"]')!.click())
	}
	it("regenerates an assistant continuation from the original user message, without duplicating the prompt", async () => {
		const rows = [...history().slice(0, 2), stored(3, "assistant", "Continuation"), stored(4, "user", "Later turn")]
		mocks.sessionMessages.mockResolvedValue(rows)
		mocks.replaceMessages.mockImplementation(() => {
			mocks.sessionMessages.mockResolvedValue(rows.slice(0, 1))
			return Promise.resolve({ ok: true, messages: rows.slice(0, 1), reactions: {} })
		})
		mocks.start.mockResolvedValue(null)
		await mount()
		act(() =>
			view.container.querySelectorAll<HTMLElement>(".chat-message.assistant .chat-message-content")[1].click(),
		)
		click("Resend")
		click("Resend")
		await flush()
		expect(mocks.replaceMessages).toHaveBeenCalledTimes(1)
		expect(mocks.replaceMessages).toHaveBeenCalledWith(
			"a",
			rows.slice(0, 1).map(({ id, role, content }) => ({ id, role, content })),
			4,
			expect.any(AbortSignal),
		)
		expect(mocks.start).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({ sessionId: "a", messages: [] }),
			expect.any(AbortSignal),
		)
		expect(mocks.enqueue).not.toHaveBeenCalled()
		expect(view.container.textContent).toContain("Earlier question")
		expect(view.container.textContent).not.toContain("Continuation")
	})

	it("does not regenerate after a stale history write", async () => {
		mocks.sessionMessages.mockResolvedValue(history())
		mocks.replaceMessages.mockRejectedValue(new ClaraApiError("Conversation changed", 409, ""))
		await mount()
		act(() => view.container.querySelector<HTMLElement>(".chat-message.assistant .chat-message-content")!.click())
		click("Resend")
		await flush()
		expect(mocks.start).not.toHaveBeenCalled()
		expect(view.container.textContent).toContain("Later answer")
	})

	it("resends the original user message directly from its action menu", async () => {
		const rows = history()
		mocks.sessionMessages.mockResolvedValue(rows)
		mocks.replaceMessages.mockImplementation(() => {
			mocks.sessionMessages.mockResolvedValue(rows.slice(0, 2))
			return Promise.resolve({ ok: true, messages: rows.slice(0, 2), reactions: {} })
		})
		await mount()
		act(() => view.container.querySelectorAll<HTMLElement>(".chat-message.user .chat-message-content")[1].click())
		click("Resend")
		await flush()
		expect(mocks.enqueue).toHaveBeenCalledWith(
			expect.objectContaining({ sessionId: "a", content: textContent("Selected question") }),
		)
		expect(mocks.start).not.toHaveBeenCalled()
	})

	it("removes the selected message, uses the canonical save response, and closes editing without another read", async () => {
		const rows = history()
		mocks.sessionMessages.mockResolvedValue(rows)
		await mount()
		editSelected()
		const save = pending<{ ok: true; messages: typeof rows; reactions: Record<number, "heart"> }>()
		mocks.replaceMessages.mockReturnValue(save.promise)
		click("Revert")
		click("Revert")
		await flush()
		expect(mocks.replaceMessages).toHaveBeenCalledTimes(1)
		expect(mocks.replaceMessages).toHaveBeenCalledWith(
			"a",
			rows.slice(0, 2).map(({ id, role, content }) => ({ id, role, content })),
			4,
			expect.any(AbortSignal),
		)
		expect(
			[...view.container.querySelectorAll<HTMLButtonElement>("button")].find(
				(button) => button.textContent === "Revert",
			)?.disabled,
		).toBe(true)
		// No read can resolve after the commit. The saved response alone must complete the action.
		mocks.sessionMessages.mockImplementation(
			() =>
				new Promise(() => {
					/* Simulate an unavailable post-commit read. */
				}),
		)
		const saved = [rows[0], { ...rows[1], content: textContent("New background result") }]
		await act(async () => {
			save.resolve({ ok: true, messages: saved, reactions: { 1: "heart" } })
			await Promise.resolve()
		})
		await flush()
		expect(view.container.querySelector('[aria-label="Edit message"]')).toBeNull()
		expect(view.container.textContent).not.toContain("Selected question")
		expect(view.container.textContent).toContain("New background result")
		expect(view.container.textContent).not.toContain("Later answer")
		expect(mocks.enqueue).not.toHaveBeenCalled()
	})
	it.each([0, 2])("reverts inclusively when selecting boundary user message %i", async (index) => {
		const rows = history().slice(0, 3)
		mocks.sessionMessages.mockResolvedValue(rows)
		mocks.replaceMessages.mockImplementation(() => {
			mocks.sessionMessages.mockResolvedValue(rows.slice(0, index))
			return Promise.resolve({ ok: true, messages: rows.slice(0, index), reactions: {} })
		})
		await mount()
		act(() =>
			view.container.querySelectorAll<HTMLElement>(".chat-message.user .chat-message-content")[index / 2].click(),
		)
		act(() => view.container.querySelector<HTMLButtonElement>('button[aria-label="Edit and resend"]')!.click())
		click("Revert")
		await flush()
		expect((mocks.replaceMessages.mock.calls[0][1] as { id: number }[]).map((row) => row.id)).toEqual(
			rows.slice(0, index).map((row) => row.id),
		)
		expect(view.container.textContent).not.toContain(index ? "Selected question" : "Earlier question")
		expect(mocks.enqueue).not.toHaveBeenCalled()
	})
	it("keeps the editor and history when the server rejects a stale write", async () => {
		mocks.sessionMessages.mockResolvedValue(history())
		mocks.replaceMessages.mockRejectedValue(
			new ClaraApiError("Conversation changed; refresh it before editing", 409, ""),
		)
		await mount()
		editSelected()
		click("Revert")
		await flush()
		expect(view.container.querySelector('[aria-label="Edit message"]')).not.toBeNull()
		expect(view.container.textContent).toContain("Later answer")
		expect(
			[...view.container.querySelectorAll<HTMLButtonElement>("button")].find(
				(button) => button.textContent === "Revert",
			)?.disabled,
		).toBe(false)
	})
	it("applies a pending revert to its original conversation when the user navigates away", async () => {
		const rows = history(),
			save = pending<{ ok: true; messages: typeof rows; reactions: Record<number, never> }>()
		mocks.sessionsList.mockResolvedValue([session("a"), session("b")])
		mocks.sessionMessages.mockImplementation((id) =>
			Promise.resolve(id === "a" ? rows : [stored(8, "user", "Other conversation")]),
		)
		mocks.replaceMessages.mockReturnValue(save.promise)
		await mount(true)
		editSelected()
		click("Revert")
		click("B")
		await flush()
		type("Other draft")
		await act(async () => {
			save.resolve({ ok: true, messages: rows.slice(0, 2), reactions: {} })
			await Promise.resolve()
		})
		await flush()
		expect(view.container.textContent).toContain("Other conversation")
		expect(view.container.textContent).not.toContain("Selected question")
		expect(text()).toBe("Other draft")
		mocks.sessionMessages.mockImplementation((id) =>
			Promise.resolve(id === "a" ? rows.slice(0, 2) : [stored(8, "user", "Other conversation")]),
		)
		click("A")
		await flush()
		expect(view.container.textContent).not.toContain("Selected question")
		expect(view.container.textContent).not.toContain("Later answer")
	})
	it("resends from before the selected message and preserves the edited content for send retries", async () => {
		const rows = history()
		mocks.sessionMessages.mockResolvedValue(rows)
		mocks.replaceMessages.mockImplementation(() => {
			mocks.sessionMessages.mockResolvedValue(rows.slice(0, 2))
			return Promise.resolve({ ok: true, messages: rows.slice(0, 2), reactions: {} })
		})
		mocks.enqueue.mockRejectedValue(new Error("Send temporarily unavailable"))
		await mount()
		editSelected()
		const field = view.container.querySelector<HTMLTextAreaElement>('[aria-label="Edit message"]')!
		// eslint-disable-next-line @typescript-eslint/unbound-method -- native setter drives React input state
		const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")?.set
		act(() => {
			setter?.call(field, "Revised question")
			field.dispatchEvent(new Event("input", { bubbles: true }))
		})
		click("Resend")
		await flush()
		expect((mocks.replaceMessages.mock.calls[0][1] as { id: number }[]).map((row) => row.id)).toEqual([1, 2])
		expect(mocks.enqueue).toHaveBeenCalledWith(
			expect.objectContaining({ sessionId: "a", content: textContent("Revised question") }),
		)
		expect(view.container.querySelector('[aria-label="Edit message"]')).toBeNull()
		expect(view.container.textContent).toContain("Revised question")
		expect(view.container.textContent).toContain("Send temporarily unavailable")
		expect(view.container.textContent).toContain("Retry")
		const requestId = (mocks.enqueue.mock.calls[0][0] as { requestId: string }).requestId
		mocks.enqueue.mockResolvedValue({
			message: { ...queued(), requestId, content: textContent("Revised question") },
		})
		click("Retry")
		await flush()
		expect((mocks.enqueue.mock.calls.at(-1)?.[0] as { requestId: string }).requestId).toBe(requestId)
	})
})

it("ignores a pre-save history read that arrives after the canonical revert response", async () => {
	const rows = [
		stored(1, "user", "Earlier"),
		stored(2, "assistant", "Answer"),
		stored(3, "user", "Selected"),
		stored(4, "assistant", "Removed tail"),
	]
	mocks.sessionMessages.mockResolvedValue(rows)
	await mount()
	act(() => view.container.querySelectorAll<HTMLElement>(".chat-message.user .chat-message-content")[1].click())
	act(() => view.container.querySelector<HTMLButtonElement>('button[aria-label="Edit and resend"]')!.click())
	const stale = pending<typeof rows>()
	mocks.sessionMessages.mockReturnValueOnce(stale.promise)
	await act(async () => {
		window.dispatchEvent(new Event("focus"))
		await Promise.resolve()
	})
	mocks.sessionMessages.mockResolvedValue(rows.slice(0, 2))
	mocks.replaceMessages.mockResolvedValue({ ok: true, messages: rows.slice(0, 2), reactions: {} })
	act(() =>
		[...view.container.querySelectorAll<HTMLButtonElement>("button")]
			.find((button) => button.textContent === "Revert")!
			.click(),
	)
	await flush()
	await act(async () => {
		stale.resolve(rows)
		await Promise.resolve()
	})
	await flush()
	expect(view.container.textContent).not.toContain("Selected")
	expect(view.container.textContent).not.toContain("Removed tail")
	expect(view.container.querySelector('[aria-label="Edit message"]')).toBeNull()
})

it("opens both context views from the chat header without sending a chat message", async () => {
	mocks.sessionContext.mockResolvedValue({ snapshot: null })
	await mount(false, true)
	act(() => view.container.querySelector<HTMLButtonElement>('button[aria-label="Inspect Clara’s context"]')!.click())
	await flush()
	expect(document.body.textContent).toContain("Last sent request")
	expect(document.body.textContent).toContain("Current preview")
	expect(mocks.sessionContext).toHaveBeenCalledWith("a", "sent", expect.any(Number), expect.any(AbortSignal))
	act(() => [...document.querySelectorAll("button")].find((b) => b.textContent === "Build current preview")!.click())
	await flush()
	expect(mocks.sessionContext).toHaveBeenCalledWith("a", "preview", expect.any(Number), expect.any(AbortSignal))
	expect(mocks.enqueue).not.toHaveBeenCalled()
})

it("queues compaction once when each chat opens, without sending a message or requeueing on ordinary renders", async () => {
	mocks.sessionsList.mockResolvedValue([session("a"), session("b")])
	await mount(true)
	expect(mocks.queueCompaction).toHaveBeenCalledExactlyOnceWith("a", expect.any(AbortSignal))
	type("Unsent draft")
	await flush()
	expect(mocks.queueCompaction).toHaveBeenCalledTimes(1)
	act(() => [...view.container.querySelectorAll("button")].find((b) => b.textContent === "B")!.click())
	await flush()
	expect(mocks.queueCompaction).toHaveBeenLastCalledWith("b", expect.any(AbortSignal))
	expect(mocks.queueCompaction).toHaveBeenCalledTimes(2)
	expect(mocks.enqueue).not.toHaveBeenCalled()
})
it("does not queue compaction for locked chats", async () => {
	mocks.sessionsList.mockResolvedValue([session("a", true)])
	await mount()
	expect(mocks.queueCompaction).not.toHaveBeenCalled()
})

it("switches the selected chat brain without sending a message or modifying global model settings", async () => {
	let sessions = [session("a"), { ...session("b"), chat_brain: "normal" as const }]
	mocks.sessionsList.mockImplementation(() => Promise.resolve(sessions))
	mocks.sessionUpdate.mockImplementation((id: string, patch: Partial<SessionRow>) => {
		sessions = sessions.map((item) => (item.id === id ? { ...item, ...patch } : item))
		return Promise.resolve(sessions.find((item) => item.id === id))
	})
	await mount(false, true)
	const button = () =>
		view.container.querySelector<HTMLButtonElement>('header button[aria-label^="Switch chat brain"]')!
	expect(button().getAttribute("aria-pressed")).toBe("false")
	act(() => button().click())
	await flush()
	expect(mocks.sessionUpdate).toHaveBeenLastCalledWith("a", { chat_brain: "subconscious" })
	expect(button().getAttribute("aria-pressed")).toBe("true")
	act(() => [...view.container.querySelectorAll("button")].find((item) => item.textContent === "B")!.click())
	await flush()
	expect(button().getAttribute("aria-pressed")).toBe("false")
	act(() => [...view.container.querySelectorAll("button")].find((item) => item.textContent === "A")!.click())
	await flush()
	expect(button().getAttribute("aria-pressed")).toBe("true")
	act(() => button().click())
	await flush()
	expect(mocks.sessionUpdate).toHaveBeenLastCalledWith("a", { chat_brain: "normal" })
	expect(mocks.enqueue).not.toHaveBeenCalled()
	expect(mocks.steer).not.toHaveBeenCalled()
	expect(mocks.read).not.toHaveBeenCalled()
})

it("shows preparation while reopening a chat without sending a new message", async () => {
	const preparation = pending<{ ok: boolean }>()
	mocks.sessionPrepare.mockReturnValue(preparation.promise)
	await mount()
	expect(view.container.textContent).toContain("Preparing memories")
	expect(mocks.enqueue).not.toHaveBeenCalled()
	act(() => preparation.resolve({ ok: true }))
	await flush()
	expect(view.container.textContent).not.toContain("Preparing memories")
})
