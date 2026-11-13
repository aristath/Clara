// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { LiveClient } from "./live-client.js"
import { readChatStream, type LiveFrame } from "./browser/index.js"
class Socket {
	static OPEN = 1
	static CONNECTING = 0
	readyState = 0
	onmessage: ((event: { data: string }) => void) | null = null
	onclose: (() => void) | null = null
	onerror: (() => void) | null = null
	sent: Record<string, unknown>[] = []
	static sockets: Socket[] = []
	constructor() {
		Socket.sockets.push(this)
	}
	send(data: string) {
		this.sent.push(JSON.parse(data) as Record<string, unknown>)
	}
	close() {
		this.readyState = 3
		this.onclose?.()
	}
	frame(frame: LiveFrame) {
		this.readyState = 1
		this.onmessage?.({ data: JSON.stringify(frame) })
	}
}
let client: LiveClient
beforeEach(() => {
	vi.useFakeTimers()
	Socket.sockets = []
	vi.stubGlobal("WebSocket", Socket)
	client = new LiveClient(() => "ws://example.test/api/live/ws")
})
afterEach(() => {
	vi.useRealTimers()
	vi.unstubAllGlobals()
})
it("shares activity and audio subscriptions and cleans up a tab's socket", () => {
	const a = vi.fn(),
		b = vi.fn(),
		unA = client.subscribeActivity(a),
		unB = client.subscribeActivity(b),
		unLevel = client.subscribeLevel("input", vi.fn())
	expect(Socket.sockets).toHaveLength(1)
	const socket = Socket.sockets[0]
	socket.frame({ type: "hello", instance: "one" })
	expect(socket.sent.filter((frame) => frame.type === "subscribe" && frame.channel === "activity")).toHaveLength(1)
	socket.frame({ type: "activity", id: "activity", seq: 1, event: { seq: 7, ts: "now", type: "one", event: {} } })
	expect(a).toHaveBeenCalledOnce()
	expect(b).toHaveBeenCalledOnce()
	unA()
	expect(socket.readyState).toBe(1)
	unB()
	unLevel()
	expect(socket.readyState).toBe(3)
	expect(vi.getTimerCount()).toBe(0)
})
it("recovers a silent socket on wake, resumes activity with epoch and cursor, and notifies reset", async () => {
	const unsubscribe = client.subscribeActivity(vi.fn()),
		reset = vi.fn(),
		unReset = client.subscribeReset(reset)
	const first = Socket.sockets[0]
	first.frame({ type: "hello", instance: "one" })
	first.frame({ type: "activity", id: "activity", seq: 1, event: { seq: 7, ts: "now", type: "one", event: {} } })
	vi.setSystemTime(Date.now() + 40_000)
	window.dispatchEvent(new Event("focus"))
	expect(first.readyState).toBe(3)
	await vi.advanceTimersByTimeAsync(400)
	const second = Socket.sockets[1]
	second.frame({ type: "hello", instance: "two" })
	expect(second.sent).toContainEqual({
		type: "subscribe",
		id: "activity",
		channel: "activity",
		instance: "one",
		after: 7,
	})
	second.frame({ type: "reset", id: "activity", instance: "two", cursor: 0, reason: "restart" })
	expect(reset).toHaveBeenCalledWith("restart")
	unsubscribe()
	unReset()
})
it("delivers ordered NDJSON without imposing a total generation timeout", async () => {
	const abort = new AbortController(),
		promise = client.openChat("s", abort.signal)
	const socket = Socket.sockets[0]
	socket.frame({ type: "hello", instance: "one" })
	const id = String(socket.sent.find((frame) => frame.channel === "chat")!.id)
	socket.frame({
		type: "subscribed",
		id,
		metadata: { runId: "r", assistantMessageId: 2, originalAssistantMessageId: 2 },
	})
	const stream = await promise
	expect(stream?.runId).toBe("r")
	await vi.advanceTimersByTimeAsync(30_000)
	socket.frame({ type: "heartbeat" })
	await vi.advanceTimersByTimeAsync(30_000)
	socket.frame({ type: "data", id, seq: 1, data: '{"type":"text","text":"Hello","eventIndex":0}\n' })
	socket.frame({ type: "end", id, seq: 2 })
	const result = await readChatStream(stream!.body, { requireEndEvent: true })
	expect(result).toMatchObject({ type: "message", content: { parts: [{ type: "text", text: "Hello" }] } })
	expect(Socket.sockets).toHaveLength(1)
	expect(vi.getTimerCount()).toBe(0)
})
it("bounds delivery to a slow reader and acknowledges deferred chunks when it pulls", async () => {
	const keep = client.subscribeActivity(vi.fn()),
		promise = client.openChat("s")
	const socket = Socket.sockets[0]
	socket.frame({ type: "hello", instance: "one" })
	const id = String(socket.sent.find((frame) => frame.channel === "chat")!.id)
	socket.frame({
		type: "subscribed",
		id,
		metadata: { runId: "r", assistantMessageId: 2, originalAssistantMessageId: 2 },
	})
	const stream = (await promise)!,
		data = "x".repeat(16 * 1024)
	for (let seq = 1; seq <= 12; seq++) socket.frame({ type: "data", id, seq, data })
	expect(socket.sent.filter((frame) => frame.type === "ack").length).toBeLessThan(12)
	const reader = stream.body.getReader()
	for (let i = 0; i < 12; i++) await reader.read()
	expect(socket.sent.filter((frame) => frame.type === "ack")).toHaveLength(12)
	await reader.cancel()
	keep()
})
it("turns unavailable run replay into snapshot reconciliation and releases the subscription", async () => {
	const keep = client.subscribeActivity(vi.fn()),
		reset = vi.fn(),
		unReset = client.subscribeReset(reset),
		promise = client.openChat("s", undefined, { runId: "r", afterEventIndex: 20 })
	const socket = Socket.sockets[0]
	socket.frame({ type: "hello", instance: "one" })
	const id = String(socket.sent.find((frame) => frame.channel === "chat")!.id)
	socket.frame({ type: "error", id, status: 409, error: "Unavailable cursor" })
	expect(await promise).toBeNull()
	expect(reset).toHaveBeenCalledWith("invalid")
	keep()
	unReset()
})

it("resets playbook replay after reconnect without repeating its execution request", async () => {
	const { readPlaybookRunStream, applyPlaybookRunEvent, initialPlaybookRunViewState } =
		await import("./browser/index.js")
	const keep = client.subscribeActivity(vi.fn()),
		promise = client.openPlaybook("p", "p-run")
	const first = Socket.sockets[0]
	first.frame({ type: "hello", instance: "one" })
	const id = String(first.sent.find((frame) => frame.channel === "playbook")!.id)
	first.frame({
		type: "subscribed",
		id,
		metadata: { runId: "p-run", assistantMessageId: null, originalAssistantMessageId: null },
	})
	let state = initialPlaybookRunViewState("running")
	const body = (await promise)!,
		reading = readPlaybookRunStream(body, (event) => {
			state = applyPlaybookRunEvent(state, event).state
		})
	first.frame({ type: "data", id, seq: 1, data: 'data: {"type":"node:start","id":"a","label":"A"}\n\n' })
	// Simulate a split event that cannot be completed on the old transport.
	first.frame({ type: "data", id, seq: 2, data: 'data: {"type":"node:token","text":"unfinished' })
	await Promise.resolve()
	first.close()
	await vi.advanceTimersByTimeAsync(400)
	const second = Socket.sockets[1]
	second.frame({ type: "hello", instance: "one" })
	second.frame({
		type: "subscribed",
		id,
		metadata: { runId: "p-run", assistantMessageId: null, originalAssistantMessageId: null },
	})
	second.frame({
		type: "data",
		id,
		seq: 1,
		data: 'data: {"type":"node:start","id":"a","label":"A"}\n\ndata: {"type":"node:token","id":"live","text":"Recovered","replace":true}\n\ndata: {"type":"done"}\n\n',
	})
	second.frame({ type: "end", id, seq: 2 })
	await reading
	expect(state.log).toEqual(["> A", "-- done --"])
	expect(state.liveOutput).toBe("Recovered")
	expect(state.status).toBe("done")
	expect(second.sent.filter((frame) => frame.channel === "playbook")).toHaveLength(1)
	keep()
})
