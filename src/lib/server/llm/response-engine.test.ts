import { expect, it, vi } from "vitest"
import { execFileSync } from "node:child_process"
import { resolve } from "node:path"
const loss = vi.hoisted(() => ({ before: 0, after: 0, fatal: false, calls: 0 }))
vi.mock("../core/go-engine.ts", async (original) => {
	const actual = await original<typeof import("../core/go-engine.ts")>()
	return {
		...actual,
		createGoQuery: (...args: Parameters<typeof actual.createGoQuery>) => {
			const query = actual.createGoQuery(...args)
			const wrapped = <T>(input: Record<string, unknown>): T => {
				if (!args[0]().endsWith("/llm-response")) return query<T>(input)
				loss.calls++
				if (loss.fatal) throw new actual.GoTransportError("Executable needs repair", false)
				if (loss.before-- > 0) throw new actual.GoTransportError("Disconnected before interpretation")
				const value = query<T>(input)
				if (loss.after-- > 0) throw new actual.GoTransportError("Interpretation reply lost")
				return value
			}
			return Object.assign(wrapped, { async: query.async })
		},
	}
})
import { responseCall } from "./response-engine"
import { ReasoningBuffer } from "../chat/reasoning-buffer"
import { SourceOutputGuard } from "../chat/source-output"
import { LLMOutputLoopGuard } from "./repetition-guard"
import { decodeStream } from "./agent/decode"
import { extractXmlToolCalls } from "./xml-tool-calls"

function killWorker(signal: NodeJS.Signals = "SIGKILL") {
	const children = execFileSync("pgrep", ["-P", String(process.pid), "-f", resolve(".bin/llm-response")], {
		encoding: "utf8",
	})
		.trim()
		.split("\n")
		.map(Number)
	expect(children).toHaveLength(1)
	process.kill(children[0], signal)
}
it("does not append a fragment twice after an accepted reply is lost", () => {
	const parser = new ReasoningBuffer()
	expect(parser.push("<think>")).toBe("")
	loss.after = 1
	expect(parser.push("Held")).toBe("")
	expect(parser.push("</think>Visible")).toBe("<think>Held</think>Visible")
})
it("restores held text and source filtering after actual worker loss", () => {
	const thought = new ReasoningBuffer(),
		source = new SourceOutputGuard()
	expect(thought.push("<think>α🐶")).toBe("")
	expect(source.push('[clara_source session_id="s" message_id=1]\n')).toBe("")
	killWorker()
	expect(thought.push("</think>Done")).toBe("<think>α🐶</think>Done")
	expect(source.push("Visible")).toBe("Visible")
})
it("restores decoder state without replaying already yielded tokens or calling the source twice", async () => {
	let starts = 0
	const chunks = async function* () {
		await Promise.resolve()
		starts++
		yield { choices: [{ delta: { content: "First" } }] }
		killWorker()
		yield {
			choices: [
				{
					delta: {
						content: " second",
						tool_calls: [{ index: 0, id: "c", function: { name: "read", arguments: "{}" } }],
					},
					finish_reason: "tool_calls",
				},
			],
		}
	}
	const decoder = decodeStream(chunks())
	const events = []
	let item = await decoder.next()
	while (!item.done) {
		events.push(item.value)
		item = await decoder.next()
	}
	expect(starts).toBe(1)
	expect(events.map((e) => e.text)).toEqual(["First", " second"])
	expect(item.value).toEqual({
		content: "First second",
		reasoning: "",
		toolCalls: [{ id: "c", name: "read", arguments: "{}" }],
		finishReason: "tool_calls",
	})
})
it("recovers the exact repeat buffer and observation cadence", () => {
	const guard = new LLMOutputLoopGuard({ windowBytes: 12, repeats: 3, checkIntervalMs: 5 })
	expect(guard.observe("abcabc", 10)).toBeNull()
	killWorker()
	expect(guard.observe("abc", 14)).toBeNull()
	expect(guard.observe("abc", 15)).toMatchObject({ period: 3, repeats: 3, snippet: "abc" })
})
it("releases synchronous callers on persistent outage and preserves identity allocation across workers", () => {
	const first = extractXmlToolCalls("<tool_call><function=a>{}</function></tool_call>")[0].id
	loss.before = 100
	loss.calls = 0
	try {
		expect(() => responseCall("delta", [{}])).toThrow("Disconnected")
		expect(loss.calls).toBe(2)
	} finally {
		loss.before = 0
	}
	killWorker()
	const next = extractXmlToolCalls("<tool_call><function=a>{}</function></tool_call>")[0].id
	expect(next).not.toBe(first)
	loss.fatal = true
	try {
		expect(() => responseCall("delta", [{}])).toThrow("Executable needs repair")
	} finally {
		loss.fatal = false
	}
})

it("keeps the repetition tail bounded while a log-only stream continues", () => {
	const guard = new LLMOutputLoopGuard({ windowBytes: 12, repeats: 3, checkIntervalMs: 5 })
	for (let i = 0; i < 100; i++) guard.append("abcdef")
	expect((guard as unknown as { buffer: Buffer }).buffer.length).toBe(12)
	expect(guard.scan()).toBeNull()
	guard.append("abcdabcdabcd")
	expect(guard.scan()).toMatchObject({ period: 4 })
})

it("keeps an existing inner-thought source available when the response interpreter is unavailable", async () => {
	const { sourcePrompt } = await import("../inner-voice/store")
	const { FileChatStore } = await import("../chat/file-store")
	const { mkdtempSync, rmSync } = await import("node:fs")
	const { tmpdir } = await import("node:os")
	const { join } = await import("node:path")
	const { createHash } = await import("node:crypto")
	const content = "Keep considering this question."
	const directory = mkdtempSync(join(tmpdir(), "clara-thought-source-outage-"))
	const files = new FileChatStore(directory, "user-1", false)
	files.create({
		format: 2,
		id: "source",
		name: "Source",
		name_source: "manual",
		created_at: 1000,
		updated_at: 1000,
		agent_id: null,
		archived_at: null,
		meta: {},
	})
	const message = files.appendMessage("source", "assistant", {
		version: 1,
		parts: [{ type: "tool_call", id: "c", name: "inner_thought_start", args: JSON.stringify({ content }) }],
	})!
	const source = {
		userId: "user-1",
		sessionId: "source",
		messageId: message.id,
		callId: "c",
		promptHash: createHash("sha256").update(content).digest("hex"),
	}
	loss.fatal = true
	try {
		const calls = loss.calls
		expect(sourcePrompt(source, files)).toBe(content)
		expect(loss.calls).toBe(calls)
	} finally {
		loss.fatal = false
		rmSync(directory, { recursive: true, force: true })
	}
})

it("does not repeat a tool action or model round after losing the interpreter between argument fragments", async () => {
	const { runAgent } = await import("./agent/engine")
	let round = 0
	const stream = vi.fn(async function* () {
		await Promise.resolve()
		if (round++ === 0) {
			yield {
				choices: [
					{ delta: { tool_calls: [{ index: 0, id: "c", function: { name: "read", arguments: "{" } }] } },
				],
			}
			killWorker()
			yield {
				choices: [
					{
						delta: { tool_calls: [{ index: 0, function: { arguments: '"x":3}' } }] },
						finish_reason: "tool_calls",
					},
				],
			}
		} else yield { choices: [{ delta: { content: "Done" }, finish_reason: "stop" }] }
	})
	const run = vi.fn(() => Promise.resolve("Read."))
	const agent = runAgent({ messages: [], stream, run, maxRounds: 2 })
	let item = await agent.next()
	while (!item.done) item = await agent.next()
	expect(stream).toHaveBeenCalledTimes(2)
	expect(run).toHaveBeenCalledExactlyOnceWith("read", { x: 3 }, "c")
	expect(item.value.content).toBe("Done")
})

it("leaves repeat state unchanged when an observation cannot be interpreted", () => {
	const guard = new LLMOutputLoopGuard({ windowBytes: 12, repeats: 3, checkIntervalMs: 0 })
	guard.append("abcabc")
	loss.before = 100
	try {
		expect(() => guard.observe("abc", 1)).toThrow("Disconnected")
	} finally {
		loss.before = 0
	}
	expect(guard.scan()).toBeNull()
	expect(guard.observe("abc", 2)).toMatchObject({ period: 3 })
})

it("recovers an idle worker terminated with SIGTERM without losing held output", () => {
	const parser = new ReasoningBuffer()
	expect(parser.push("<think>Still working")).toBe("")
	killWorker("SIGTERM")
	expect(parser.push("</think>Done")).toBe("<think>Still working</think>Done")
})
