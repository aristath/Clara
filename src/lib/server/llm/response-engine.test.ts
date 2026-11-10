import { modelTestEndpoint, modelTestClient } from "./http-test-support"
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
import { nativeAgent } from "./native-request"
import { toolCallIds, xmlToolCallIds } from "./tool-calls"

function killWorker(signal: NodeJS.Signals = "SIGKILL") {
	const children = execFileSync("ps", ["--ppid", String(process.pid), "-o", "pid=,args="], { encoding: "utf8" })
		.split("\n")
		.filter((line) => line.includes(resolve(".bin/llm-response")) && !line.includes("--request"))
		.map((line) => Number(line.trim().split(/\s/, 1)[0]))
	expect(children).toHaveLength(1)
	process.kill(children[0], signal)
}
it("retries a lost pure interpretation reply without changing the result", () => {
	loss.after = 1
	expect(responseCall("visible", ["<think>private</think>Visible α🐶"])).toBe("Visible α🐶")
})

it("recovers pure output interpretation after actual idle worker loss", () => {
	expect(responseCall("visible", ["<think>private</think>Visible α🐶"])).toBe("Visible α🐶")
	killWorker()
	expect(responseCall("visible", ["<think>private</think>Visible α🐶"])).toBe("Visible α🐶")
})

it("releases synchronous callers on persistent outage and preserves identity allocation across workers", () => {
	responseCall("visible", ["output"])
	const first = xmlToolCallIds([{ name: "a", arguments: "{}" }])[0].id
	loss.before = 100
	loss.calls = 0
	try {
		expect(() => responseCall("visible", ["output"])).toThrow("Disconnected")
		expect(loss.calls).toBe(2)
	} finally {
		loss.before = 0
	}
	killWorker()
	const next = xmlToolCallIds([{ name: "a", arguments: "{}" }])[0].id
	expect(next).not.toBe(first)
	loss.fatal = true
	try {
		expect(() => responseCall("visible", ["output"])).toThrow("Executable needs repair")
	} finally {
		loss.fatal = false
	}
})

it("keeps an existing inner-thought source available when the response interpreter is unavailable", async () => {
	const { sourcePrompt } = await import("../inner-voice/store.test-support")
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

it("does not repeat native inference or a tool action after its separate pure worker dies", async () => {
	let round = 0
	const provider = vi.fn(() => ({
		async *[Symbol.asyncIterator]() {
			await Promise.resolve()
			if (round++ === 0) {
				yield {
					choices: [
						{
							delta: {
								content: "First",
								tool_calls: [{ index: 0, id: "c", function: { name: "read", arguments: "{" } }],
							},
						},
					],
				}
				responseCall("visible", ["Pure calculation"])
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
		},
	}))
	const run = vi.fn((_name: string, _args: Record<string, unknown>, _id: string) => "Read.")
	const agent = nativeAgent(
		await modelTestClient(provider),
		{ messages: [], request: { model: "fixture", contextWindow: 64000 }, resultLimitTemplate: "", maxRounds: 2 },
		{},
		async (event) => {
			await Promise.resolve()
			if (event.type === "prepare") return { request: { messages: event.messages } }
			if (event.type === "call-ids") return { calls: toolCallIds(event.calls) }
			if (event.type === "turn") return {}
			if (event.type !== "tool") throw new Error("Unexpected callback")
			run(event.call.name, event.args, event.call.id)
			return { result: "Read." }
		},
	)
	let item = await agent.next()
	while (!item.done) item = await agent.next()
	expect(provider).toHaveBeenCalledTimes(2)
	expect(run).toHaveBeenCalledExactlyOnceWith("read", { x: 3 }, "c")
	expect(item.value.content).toBe("Done")
})

it("recovers an idle pure worker terminated with SIGTERM", () => {
	expect(responseCall("visible", ["<think>Private</think>Still working"])).toBe("Still working")
	killWorker("SIGTERM")
	expect(responseCall("visible", ["<think>Private</think>Done"])).toBe("Done")
})

it("rebuilds a lost metadata owner without failing the caller or starting inference", async () => {
	const { fetchModelContextWindow } = await import("../integrations/llm")
	let started!: () => void
	const admitted = new Promise<void>((resolve) => {
		started = resolve
	})
	let calls = 0
	const provider = vi.fn<typeof fetch>((url, init) => {
		if (++calls === 1) {
			started()
			return new Promise((_resolve, reject) =>
				init?.signal?.addEventListener("abort", () => reject(new Error("owner stopped")), { once: true }),
			)
		}
		return Promise.resolve(
			Response.json(
				typeof url === "string" && url.endsWith("/api/models") ? [{ id: "fixture", context: 8192 }] : [],
			),
		)
	})
	const endpoint = await modelTestEndpoint(provider)
	const pending = fetchModelContextWindow(endpoint, "test", "fixture", new AbortController().signal)
	await admitted
	killWorker()
	expect(await pending).toBe(8192)
	expect(provider.mock.calls.every(([, init]) => init?.method === "GET")).toBe(true)
	expect(calls).toBe(3)
})
