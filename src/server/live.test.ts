import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { WebSocket, WebSocketServer } from "ws"
import { LIVE_PROTOCOL, LIVE_WINDOW_BYTES, type LiveFrame } from "@clara/shared"
import type { ChatRun } from "$lib/server/chat/run-state"
import { emitActivity, resetActivityForTests, activityReplayState } from "$lib/server/observability/activity"
const mocks = vi.hoisted(() => ({
	run: null as ChatRun | null,
	playbookOwner: "user-1",
	listeners: new Set<() => void>(),
	unsub: vi.fn(),
	levels: new Map<string, (level: { peak: number; available: boolean }) => void>(),
}))
vi.mock("$lib/server/core/app-store", () => ({
	getAppHandle: () => ({
		getPlaybookRun: (id: string) =>
			id === "p-run"
				? { playbookId: "p", runAsUserId: mocks.playbookOwner, triggeringUserId: mocks.playbookOwner }
				: null,
	}),
}))
vi.mock("$lib/server/core/users", () => ({ runWithUserContext: (_user: string, fn: () => unknown) => fn() }))
vi.mock("$lib/server/chat/sessions", () => ({ getChatSession: () => ({ id: "s" }), chatSessionIsLocked: () => false }))
vi.mock("$lib/server/chat/run-state", () => ({
	cleanupRecentChatRuns: () => {
		/* No expired fixture runs. */
	},
	getChatRun: () => mocks.run,
	getActiveOrRecentChatRun: () => mocks.run,
	subscribeChatRun: (_run: ChatRun, callback: () => void) => {
		mocks.listeners.add(callback)
		return () => {
			mocks.listeners.delete(callback)
			mocks.unsub()
		}
	},
}))
vi.mock("$lib/server/integrations/input-meter", () => ({
	subscribeInputMeter: (_user: string, fn: (level: { peak: number; available: boolean }) => void) => {
		mocks.levels.set("input", fn)
		return () => mocks.levels.delete("input")
	},
}))
vi.mock("$lib/server/integrations/playback-meter", () => ({
	subscribePlaybackMeter: (_user: string, fn: (level: { peak: number; available: boolean }) => void) => {
		mocks.levels.set("output", fn)
		return () => mocks.levels.delete("output")
	},
}))
import { openLiveSocket } from "./live"
let server: WebSocketServer, client: WebSocket, frames: LiveFrame[]
beforeEach(async () => {
	resetActivityForTests()
	mocks.playbookOwner = "user-1"
	mocks.unsub.mockClear()
	mocks.listeners.clear()
	mocks.levels.clear()
	frames = []
	mocks.run = {
		id: "r",
		sessionId: "s",
		assistantMessageId: 2,
		assistantMessageCreatedAt: 1000,
		rootAssistantMessageId: 2,
		streamEvents: [],
		status: "running",
		abort: new AbortController(),
	} as unknown as ChatRun
	server = new WebSocketServer({ port: 0 })
	server.on("connection", (socket) => openLiveSocket(socket, "user-1"))
	await new Promise<void>((resolve) => server.once("listening", resolve))
	const address = server.address() as { port: number }
	client = new WebSocket(`ws://127.0.0.1:${address.port}`, LIVE_PROTOCOL)
	client.on("message", (data) =>
		frames.push(
			JSON.parse(
				(Array.isArray(data)
					? Buffer.concat(data)
					: data instanceof ArrayBuffer
						? Buffer.from(data)
						: data
				).toString("utf8"),
			) as LiveFrame,
		),
	)
	await expect.poll(() => frames.some((frame) => frame.type === "hello")).toBe(true)
})
afterEach(async () => {
	client.terminate()
	for (const socket of server.clients) socket.terminate()
	await new Promise<void>((resolve) => server.close(() => resolve()))
})
const send = (value: unknown) => client.send(JSON.stringify(value))
it("uses existing run replay, chunks large events under an acknowledged window, and never stops generation", async () => {
	mocks.run!.streamEvents = [{ type: "text", text: "x".repeat(2 * 1024 * 1024) }]
	send({ type: "subscribe", channel: "chat", id: "c", sessionId: "s" })
	await expect.poll(() => frames.filter((frame) => frame.type === "data").length).toBeGreaterThan(5)
	await new Promise((resolve) => setTimeout(resolve, 30))
	const bytes = frames
		.filter((frame) => frame.type === "data")
		.reduce((sum, frame) => sum + Buffer.byteLength(JSON.stringify(frame)), 0)
	expect(bytes).toBeLessThan(LIVE_WINDOW_BYTES + 100_000)
	expect(bytes).toBeGreaterThan(LIVE_WINDOW_BYTES)
	let cursor = 0
	for (let attempts = 0; attempts < 100; attempts++) {
		for (const frame of frames.slice(cursor)) if ("seq" in frame) send({ type: "ack", seq: frame.seq })
		cursor = frames.length
		if (
			frames
				.filter((frame) => frame.type === "data")
				.reduce((sum, frame) => sum + (frame.type === "data" ? frame.data.length : 0), 0) >
			2 * 1024 * 1024
		)
			break
		await new Promise((resolve) => setTimeout(resolve, 5))
	}
	const text = frames
		.filter((frame) => frame.type === "data")
		.map((frame) => (frame.type === "data" ? frame.data : ""))
		.join("")
	expect((JSON.parse(text) as { text: string }).text).toBe("x".repeat(2 * 1024 * 1024))
	send({ type: "unsubscribe", id: "c" })
	await expect.poll(() => mocks.listeners.size).toBe(0)
	expect(mocks.run!.abort.signal.aborted).toBe(false)
})
it("detects restart and expired activity cursors and isolates users", async () => {
	const instance = activityReplayState().instance
	send({ type: "subscribe", id: "a", channel: "activity", after: 1, instance: "old-instance" })
	await expect.poll(() => frames.some((frame) => frame.type === "reset" && frame.reason === "restart")).toBe(true)
	emitActivity({ type: "private", userId: "user-2" })
	emitActivity({ type: "visible", userId: "user-1" })
	await expect
		.poll(() => frames.some((frame) => frame.type === "activity" && frame.event.type === "visible"))
		.toBe(true)
	expect(frames.some((frame) => frame.type === "activity" && frame.event.type === "private")).toBe(false)
	send({ type: "unsubscribe", id: "a" })
	for (let i = 0; i < 5100; i++) emitActivity({ type: "filler" })
	send({ type: "subscribe", id: "b", channel: "activity", after: 1, instance })
	await expect
		.poll(() => frames.some((frame) => frame.type === "reset" && frame.id === "b" && frame.reason === "expired"))
		.toBe(true)
})
it("reports invalid run cursors instead of silently completing missing replay", async () => {
	send({ type: "subscribe", id: "c", channel: "chat", sessionId: "s", after: 20 })
	await expect.poll(() => frames.some((frame) => frame.type === "error" && frame.status === 409)).toBe(true)
	expect(mocks.run!.abort.signal.aborted).toBe(false)
})
it("coalesces transient levels while delivery is paused", async () => {
	mocks.run!.streamEvents = [{ type: "text", text: "x".repeat(512 * 1024) }]
	send({ type: "subscribe", id: "c", channel: "chat", sessionId: "s" })
	await expect.poll(() => frames.filter((frame) => frame.type === "data").length).toBeGreaterThan(5)
	send({ type: "subscribe", id: "output", channel: "output" })
	await expect.poll(() => mocks.levels.has("output")).toBe(true)
	for (let i = 0; i <= 100; i++) mocks.levels.get("output")?.({ peak: i / 100, available: true })
	expect(frames.some((frame) => frame.type === "level")).toBe(false)
	for (const frame of [...frames]) if ("seq" in frame) send({ type: "ack", seq: frame.seq })
	await expect.poll(() => frames.filter((frame) => frame.type === "level").length).toBe(1)
	expect(frames.find((frame) => frame.type === "level")).toMatchObject({ peak: 1 })
})

it("streams existing playbook replay and token snapshots and unsubscribes without aborting work", async () => {
	const { startLiveRunStream, emitToLiveRunStream, finishLiveRunStream } =
		await import("$lib/server/playbooks/live-run-streams")
	const entry = startLiveRunStream("p-run")
	emitToLiveRunStream("p-run", { type: "node:start", id: "a", label: "A" })
	send({ type: "subscribe", id: "p", channel: "playbook", playbookId: "p", runId: "p-run" })
	await expect
		.poll(() => frames.some((frame) => frame.type === "data" && frame.data.includes("node:start")))
		.toBe(true)
	emitToLiveRunStream("p-run", { type: "node:token", id: "a", text: "First" })
	emitToLiveRunStream("p-run", { type: "node:token", id: "a", text: " second" })
	await expect
		.poll(() => frames.some((frame) => frame.type === "data" && frame.data.includes("First second")))
		.toBe(true)
	expect(frames.some((frame) => frame.type === "data" && frame.data.includes('"replace":true'))).toBe(true)
	emitToLiveRunStream("p-run", { type: "done" })
	finishLiveRunStream("p-run", "done")
	await expect.poll(() => frames.some((frame) => frame.type === "end" && frame.id === "p")).toBe(true)
	expect(entry.listeners.size).toBe(0)
	expect(entry.abort.signal.aborted).toBe(false)
})

it("does not expose caller-scoped playbook output to another profile", async () => {
	const { startLiveRunStream, emitToLiveRunStream } = await import("$lib/server/playbooks/live-run-streams")
	startLiveRunStream("p-run")
	emitToLiveRunStream("p-run", { type: "node:token", id: "private", text: "Private output" })
	mocks.playbookOwner = "user-2"
	send({ type: "subscribe", id: "p", channel: "playbook", playbookId: "p", runId: "p-run" })
	await expect
		.poll(() => frames.some((frame) => frame.type === "error" && frame.id === "p" && frame.status === 404))
		.toBe(true)
	expect(frames.some((frame) => frame.type === "data")).toBe(false)
})
