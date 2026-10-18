import { expect, it, vi } from "vitest"
import { ChatCompactor } from "./compaction-service"
import { readCompactRecord } from "./compact-view"
import { testChatFiles, fixtureSession, fixtureMessage } from "./file-test-support"
import { onChatArchiveChange } from "./file-store"

const slm = () => Promise.resolve({ output: "Short.", finish_reason: "stop" })
it("prioritizes newly finalized messages over historical backfill and schedules them from canonical writes", async () => {
	const files = testChatFiles()
	fixtureSession(files, "old")
	fixtureMessage(files, "old", "user", "Historical text. ".repeat(15))
	fixtureSession(files, "new")
	const compress = vi.fn(() => Promise.resolve("draft"))
	const queue = new ChatCompactor({ compress, slm }, () => false)
	queue.schedule(files, "old", false)
	const unsubscribe = onChatArchiveChange((store, id) => queue.schedule(store, id))
	try {
		const id = fixtureMessage(files, "new", "assistant", "New text. ".repeat(20), 2, "streaming")
		files.updateMessage("new", id, (message) => {
			message.state = "final"
			message.finalized_at = 3
		})
		await queue.tick()
		expect(compress).toHaveBeenCalledWith("New text. ".repeat(20), expect.any(AbortSignal))
		expect(readCompactRecord(files.directory, "old", files.messages("old")[0])).toBeNull()
	} finally {
		unsubscribe()
		await queue.stop()
	}
})
it("compacts finalized rows serially, skips streaming output, reuses completed records, and backfills after restart", async () => {
	const files = testChatFiles()
	fixtureSession(files, "chat")
	const first = fixtureMessage(files, "chat", "user", "A long message with detail. ".repeat(10))
	fixtureMessage(files, "chat", "assistant", "unfinished", 2, "streaming")
	const compress = vi.fn(() => Promise.resolve("draft"))
	const queue = new ChatCompactor({ compress, slm }, () => false)
	queue.schedule(files, "chat")
	await Promise.all([queue.tick(), queue.tick()])
	expect(compress).toHaveBeenCalledOnce()
	expect(readCompactRecord(files.directory, "chat", files.messages("chat")[0])?.messageId).toBe(first)
	await queue.stop()
	const restarted = new ChatCompactor({ compress, slm }, () => false)
	restarted.schedule(files, "chat")
	await restarted.tick()
	expect(compress).toHaveBeenCalledOnce()
	await restarted.stop()
})

it.each(["edit", "delete"])("does not publish a late result after source %s", async (action) => {
	const files = testChatFiles()
	fixtureSession(files, "chat")
	const id = fixtureMessage(files, "chat", "user", "Long original text. ".repeat(10))
	let release!: (text: string) => void
	const queue = new ChatCompactor(
		{
			compress: () =>
				new Promise((resolve) => {
					release = resolve
				}),
			slm,
		},
		() => false,
	)
	queue.schedule(files, "chat")
	const running = queue.tick()
	if (action === "edit")
		files.updateMessage("chat", id, (m) => {
			m.content.parts = [{ type: "text", text: "Edited original" }]
		})
	else files.delete("chat")
	release("draft")
	await running
	if (action === "edit") expect(readCompactRecord(files.directory, "chat", files.messages("chat")[0])).toBeNull()
	else expect(files.read("chat")).toBeNull()
	await queue.stop()
})

it("waits for foreground work, retries transient failures after cooldown, and cancels active inference on shutdown", async () => {
	const files = testChatFiles()
	fixtureSession(files, "chat")
	fixtureMessage(files, "chat", "user", "Long message. ".repeat(10))
	const busy = vi.fn(() => true)
	const compress = vi.fn(() => Promise.reject(new Error("unavailable")))
	const queue = new ChatCompactor({ compress, slm }, busy)
	queue.schedule(files, "chat")
	await queue.tick(10)
	expect(compress).not.toHaveBeenCalled()
	busy.mockReturnValue(false)
	await queue.tick(10)
	await queue.tick(11)
	expect(compress).toHaveBeenCalledOnce()
	await queue.tick(300011)
	expect(compress).toHaveBeenCalledTimes(2)
	await queue.stop()
	const next = new ChatCompactor(
		{
			compress: (_text, signal) =>
				new Promise((_resolve, reject) => {
					signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true })
				}),
			slm,
		},
		() => false,
	)
	next.schedule(files, "chat")
	const tick = next.tick(600012)
	await next.stop()
	await tick
})
