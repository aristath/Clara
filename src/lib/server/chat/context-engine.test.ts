import { expect, it, vi } from "vitest"
import { execFileSync } from "node:child_process"
import { resolve } from "node:path"

const loss = vi.hoisted(() => ({ before: 0, after: 0, fatal: false, calls: 0 }))
vi.mock("../core/go-engine.ts", async (original) => {
	const actual = await original<typeof import("../core/go-engine.ts")>()
	// This test replaces the transport factory, so open its disposable Core
	// socket explicitly while faulting only the separate calculation worker.
	const { startCoreTestOwner } = await import("../../../server/test-core-owner")
	const { CLARA_DIR } = await import("../core/paths")
	const { appRoot } = await import("../core/app-root")
	const { afterAll } = await import("vitest")
	const owner = await startCoreTestOwner()
	await owner.openRoot(CLARA_DIR, appRoot())
	afterAll(() => owner.close())
	return {
		...actual,
		createGoQuery: (...args: Parameters<typeof actual.createGoQuery>) => {
			const query = actual.createGoQuery(...args)
			const wrapped = <T>(input: Record<string, unknown>): T => {
				if (!args[0]().endsWith("/chat-context")) return query<T>(input)
				loss.calls++
				if (loss.fatal) throw new actual.GoTransportError("Executable needs repair", false)
				if (loss.before-- > 0) throw new actual.GoTransportError("Disconnected before calculation")
				const value = query<T>(input)
				if (loss.after-- > 0) throw new actual.GoTransportError("Reply lost after calculation")
				return value
			}
			return Object.assign(wrapped, { async: query.async })
		},
	}
})
import { contextCall } from "./context-engine.ts"
import { compactMessage } from "./compaction"
import { compactSource, writeCompactRecord } from "./compact-view"
import { fixtureSession, fixtureMessage, testChatFiles } from "./file-test-support"
import { saveContextSnapshot, readContextSnapshot } from "./context-snapshot"

it("retries a retained calculation after disconnection or reply loss without changing its input", () => {
	const messages = [{ role: "user", content: "Greek αβ and an emoji 🙂" }]
	const before = structuredClone(messages)
	const expected = contextCall("estimate", [messages, [], "safety"])
	loss.before = 1
	loss.calls = 0
	expect(contextCall("estimate", [messages, [], "safety"])).toBe(expected)
	expect(loss.calls).toBe(2)
	loss.after = 1
	loss.calls = 0
	expect(contextCall("estimate", [messages, [], "safety"])).toBe(expected)
	expect(loss.calls).toBe(2)
	expect(messages).toEqual(before)
})

it("releases synchronous callers after persistent worker failure so healthy work can continue", () => {
	loss.before = 100
	loss.calls = 0
	try {
		expect(() => contextCall("estimate", [[], [], "safety"])).toThrow("Disconnected before calculation")
		expect(loss.calls).toBe(2)
	} finally {
		loss.before = 0
	}
	expect(contextCall("estimate", [[], [], "safety"])).toBe(0)
})
it("replaces an actually killed native worker and resumes the calculation", () => {
	contextCall("estimate", [[], [], "safety"])
	const executable = resolve(".bin/chat-context")
	const children = execFileSync("pgrep", ["-P", String(process.pid), "-f", executable], { encoding: "utf8" })
		.trim()
		.split("\n")
		.map(Number)
	expect(children).toHaveLength(1)
	process.kill(children[0], "SIGKILL")
	expect(contextCall("estimate", [[{ role: "user", content: "hello" }], [], "safety"])).toBe(66)
})

it("does not repeat model inference after losing the compaction calculation reply", async () => {
	const model = vi.fn(() => {
		loss.after = 1
		return Promise.resolve({ output: "Gist.", finish_reason: "stop" })
	})
	const record = await compactMessage(
		{ id: 1, role: "user", content: "word ".repeat(60) },
		{ subconcious: model },
		new AbortController().signal,
	)
	expect(model).toHaveBeenCalledOnce()
	expect(record.methods).toEqual(["subconcious"])
	expect(record.segments[0].text).toBe("Gist.")
})

it("keeps conversation saves and edit invalidation independent of the context worker", () => {
	const files = testChatFiles()
	fixtureSession(files, "chat")
	const id = fixtureMessage(files, "chat", "user", "Original words")
	const source = files.messages("chat")[0]
	writeCompactRecord(files.directory, "chat", {
		version: 4,
		messageId: id,
		source: compactSource(source),
		segments: [{ type: "text", text: "Summary." }],
		methods: ["original"],
		createdAt: 1,
	})
	saveContextSnapshot(files.directory, "chat", {
		source: "sent",
		capturedAt: 1,
		request: { model: "configured-model", messages: [{ role: "user", content: "Original words" }], tools: [] },
	})
	loss.fatal = true
	try {
		files.updateMessage("chat", id, (message) => {
			message.content.parts = [{ type: "text", text: "Edited words" }]
		})
		expect(files.messages("chat")[0].content.parts).toEqual([{ type: "text", text: "Edited words" }])
		expect(files.messages("chat")[0].compact).toBeUndefined()
		expect(readContextSnapshot(files.directory, "chat")).toBeNull()
	} finally {
		loss.fatal = false
	}
})
it("reports a broken executable and impossible input without spinning or changing the source", () => {
	loss.fatal = true
	try {
		expect(() => contextCall("estimate", [[], [], "safety"])).toThrow("Executable needs repair")
	} finally {
		loss.fatal = false
	}
	const messages = [{ role: "user", content: "Keep this request" }]
	expect(() => contextCall("rolling", [messages, { tokenLimit: NaN }])).toThrow("Invalid rolling context budget")
	expect(messages).toEqual([{ role: "user", content: "Keep this request" }])
})
