import { beforeEach, expect, it, vi } from "vitest"
import { RuntimeShutdownError } from "../core/shutdown"
import { runWithUserContext } from "../core/users"
import { pumpRun } from "./runner"
import type { PlaybookDefinition } from "$lib/types/playbook"
import type { Settings } from "$lib/types/settings"

const native = vi.hoisted(() => ({ query: vi.fn(), register: vi.fn(), writer: vi.fn(), release: vi.fn() }))
vi.mock("../core/domain-client", () => ({
	domainQueryAsync: native.query,
	executionHostIdentity: "physical-host",
	registerExecutionHost: native.register,
}))
vi.mock("./live-run-streams", () => ({ setNativePlaybookWriter: native.writer }))

const book: PlaybookDefinition = { id: "example", name: "Example", enabled: true, schedule: null, steps: [] }
const settings: Settings = {
	defaultModel: "unused",
	llmBaseUrl: "http://127.0.0.1:1/v1",
	llmApiKey: "",
	mcpServers: [],
	contextSize: 64000,
	workspace: "/tmp",
}

beforeEach(() => {
	vi.clearAllMocks()
	native.writer.mockReturnValue(native.release)
	native.query.mockResolvedValue({ result: "done" })
})

// Persistence, resume, privacy and publication assertions from runner.test.ts
// move with the owner to native playbook_pump_test.go and its actual TS traces.
it("forwards private scope and authored inputs to one native invocation with distinct public and durable identities", async () => {
	const write = vi.fn(),
		finished = vi.fn(),
		options = {
			durablePlaybookRunId: "durable-run",
			toolPermissionScope: { profile: "inner_thought" as const, sessionId: "private", settings },
			initialOutputs: { source: [{ session_id: "chat", message_id: 7 }] },
			reasoningEffort: "low",
			agentWorkOwned: true,
		}
	await expect(
		pumpRun("public-stream", book, settings, { abort: new AbortController() }, write, {
			...options,
			onFinished: finished,
		}),
	).resolves.toBe("done")
	expect(native.register).toHaveBeenCalledOnce()
	expect(native.writer).toHaveBeenCalledWith("public-stream", write)
	expect(native.query).toHaveBeenCalledExactlyOnceWith({
		domain: "playbook-execution",
		user: "user-1",
		command: "run",
		executionHost: "physical-host",
		callId: expect.stringMatching(/^physical-host:playbook:durable-run:/) as unknown,
		runId: "durable-run",
		streamId: "public-stream",
		cancelled: false,
		shutdown: false,
		request: { ...options, playbook: book, settings },
	})
	expect(native.release).toHaveBeenCalledOnce()
	expect(finished).toHaveBeenCalledOnce()
})

it("carries a pre-existing shutdown abort into registration before any native work can dispatch", async () => {
	const abort = new AbortController()
	abort.abort(new RuntimeShutdownError())
	native.query.mockResolvedValue({ result: "cancelled" })
	await expect(pumpRun("stream", book, settings, { abort }, vi.fn(), { durablePlaybookRunId: "run" })).resolves.toBe(
		"cancelled",
	)
	expect(native.query).toHaveBeenCalledExactlyOnceWith(
		expect.objectContaining({ command: "run", cancelled: true, shutdown: true }),
	)
})

it("keeps the original profile and writer until cancellation from another profile is acknowledged", async () => {
	let finishRun!: (reply: { result: string }) => void
	let acknowledge!: (reply: { result: boolean }) => void
	native.query.mockImplementation((request: { command: string }) =>
		request.command === "run"
			? new Promise((resolve) => {
					finishRun = resolve
				})
			: new Promise((resolve) => {
					acknowledge = resolve
				}),
	)
	const abort = new AbortController(),
		finished = vi.fn(),
		pending = runWithUserContext("clara", () =>
			pumpRun("stream", book, settings, { abort }, vi.fn(), {
				durablePlaybookRunId: "run",
				onFinished: finished,
			}),
		)
	expect(native.query).toHaveBeenCalledWith(expect.objectContaining({ command: "run", user: "clara" }))
	runWithUserContext("user-1", () => abort.abort())
	expect(native.query).toHaveBeenLastCalledWith({
		domain: "playbook-execution",
		user: "clara",
		command: "cancel",
		executionHost: "physical-host",
		id: "stream",
		wait: true,
		shutdown: false,
	})
	finishRun({ result: "cancelled" })
	await Promise.resolve()
	expect(native.release).not.toHaveBeenCalled()
	expect(finished).not.toHaveBeenCalled()
	acknowledge({ result: true })
	await expect(pending).resolves.toBe("cancelled")
	expect(native.release).toHaveBeenCalledOnce()
	expect(finished).toHaveBeenCalledOnce()
})

it("releases the writer after native failure and gives a later attempt its own invocation identity", async () => {
	const finished = vi.fn()
	native.query.mockResolvedValueOnce({ error: "retained run needs repair" })
	await expect(
		pumpRun("stream", book, settings, { abort: new AbortController() }, vi.fn(), {
			durablePlaybookRunId: "run",
			onFinished: finished,
		}),
	).rejects.toThrow("retained run needs repair")
	await expect(
		pumpRun("stream", book, settings, { abort: new AbortController() }, vi.fn(), { durablePlaybookRunId: "run" }),
	).resolves.toBe("done")
	const invocations = native.query.mock.calls as [{ callId: string }][]
	expect(invocations[0][0].callId).not.toBe(invocations[1][0].callId)
	expect(native.release).toHaveBeenCalledTimes(2)
	expect(finished).toHaveBeenCalledOnce()
})
