import { afterEach, expect, it, vi } from "vitest"
import { driveExecution } from "./execution-driver"
import * as interpretation from "./interpretation-engine"
import { GoTransportError } from "../core/go-engine"
import type { ExecutionStep } from "./execution-types"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { PlaybookFiles } from "./runtime-files/files"
import { orchestratorCheckpointName } from "./orchestrator-runner"
import { acquirePlaybookRun, abortActivePlaybookRun, PlaybookAlreadyRunningError } from "./run-guard"

const step: ExecutionStep = { id: "action", label: "Action", type: "shell", config: { command: "unused" } }
afterEach(() => vi.restoreAllMocks())

it("waits for the consumer to acknowledge an integration event before continuing its action", async () => {
	let dispatched = 0
	let closed = false
	const run = driveExecution({ steps: [step] }, undefined, async function* () {
		await Promise.resolve()
		try {
			yield { type: "node:token", id: step.id, text: "starting" }
			dispatched++
			return "saved output"
		} finally {
			closed = true
		}
	})
	expect((await run.next()).value).toMatchObject({ type: "node:start" })
	expect((await run.next()).value).toMatchObject({ type: "node:token" })
	await new Promise((resolve) => setImmediate(resolve))
	expect(dispatched).toBe(0)
	await run.return(undefined)
	expect(dispatched).toBe(0)
	expect(closed).toBe(true)
})

it("retains the returned action result across a lost native transition reply", async () => {
	const calculate = interpretation.interpretationCallAsync
	let dropped = false
	vi.spyOn(interpretation, "interpretationCallAsync").mockImplementation(async (op, args = []) => {
		const value = await calculate(op, args)
		if (op === "execution-next" && (args[1] as { value?: string }).value === "retained" && !dropped) {
			dropped = true
			throw new GoTransportError("Reply lost after transition")
		}
		return value
	})
	const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined)
	let dispatched = 0
	const events = []
	for await (const event of driveExecution({ steps: [step] }, undefined, async function* () {
		await Promise.resolve()
		dispatched++
		yield { type: "node:token", id: step.id, text: "received" }
		return "retained"
	}))
		events.push(event)
	expect(dropped).toBe(true)
	expect(warn).toHaveBeenCalledOnce()
	expect(dispatched).toBe(1)
	expect(events).toEqual([
		{ type: "node:start", id: step.id, label: step.label, summary: "unused" },
		{ type: "node:token", id: step.id, text: "received" },
		{ type: "node:complete", id: step.id, label: step.label, output: "retained" },
		{ type: "done" },
	])
})

it("drains admitted parallel work and stops admitting iterations after a child failure", async () => {
	const started: string[] = []
	const loop: ExecutionStep = {
		id: "each",
		label: "Each",
		type: "loop",
		config: { stepId: "source", parseAs: "lines", concurrency: 2 },
		body: [step],
	}
	const events = []
	for await (const event of driveExecution(
		{ steps: [loop], outputs: { source: "a\nb\nc\nd" } },
		undefined,
		async function* (call) {
			started.push(call.path)
			if (call.path === "each[0]") await new Promise((resolve) => setTimeout(resolve, 25))
			if (call.path === "each[1]") throw new Error("failed")
			yield { type: "node:token", id: step.id, text: "accepted result" }
			return "output"
		},
	))
		events.push(event)
	expect(started).toEqual(["each[0]", "each[1]"])
	expect(events).toContainEqual({
		type: "node:error",
		id: step.id,
		label: step.label,
		error: "failed",
		loopPath: "each[1]",
	})
	expect(events).toContainEqual({ type: "node:error", id: loop.id, label: loop.label, error: "Child step failed" })
	expect(events.at(-1)).toEqual({ type: "done" })
})

it("continues with the accepted result after replacing the actual native worker", async () => {
	const root = mkdtempSync(join(tmpdir(), "clara-execution-worker-"))
	const files = new PlaybookFiles(root)
	let dispatched = 0
	const abort = new AbortController()
	const release = acquirePlaybookRun("replacement", { source: "manual", runId: "held", abort })
	try {
		files.ensure()
		const { pid } = JSON.parse(readFileSync(join(root, "writer.json"), "utf8")) as { pid: number }
		const events = []
		for await (const event of driveExecution({ steps: [step] }, undefined, async function* () {
			dispatched++
			yield { type: "node:token", id: step.id, text: "accepted" }
			process.kill(pid, "SIGKILL")
			await vi.waitFor(() => expect(() => files.ensure()).not.toThrow(), { timeout: 5000 })
			return "survived worker replacement"
		}))
			events.push(event)
		expect(dispatched).toBe(1)
		expect(() => acquirePlaybookRun("replacement", { source: "queued", runId: "duplicate" })).toThrow(
			PlaybookAlreadyRunningError,
		)
		expect(abortActivePlaybookRun("replacement")).toBe(true)
		expect(abort.signal.aborted).toBe(true)
		expect(events).toContainEqual({
			type: "node:complete",
			id: step.id,
			label: step.label,
			output: "survived worker replacement",
		})
		expect(events.at(-1)).toEqual({ type: "done" })
	} finally {
		release()
		files.close()
		rmSync(root, { recursive: true, force: true })
	}
})

it("keeps host JSON diagnostics on a failed loop without turning it into a run-level exception", async () => {
	const raw = "{invalid"
	let expected = ""
	try {
		JSON.parse(raw)
	} catch (error) {
		expected = (error as Error).message
	}
	const loop: ExecutionStep = {
		id: "each",
		label: "Each",
		type: "loop",
		config: { stepId: "source", parseAs: "json-array" },
		body: [step],
	}
	const events = []
	for await (const event of driveExecution(
		{ steps: [loop], outputs: { source: raw } },
		undefined,
		async function* () {
			await Promise.resolve()
			yield { type: "node:token", id: step.id, text: "unexpected" }
			return "unexpected"
		},
	))
		events.push(event)
	expect(events).toContainEqual({ type: "node:error", id: loop.id, label: loop.label, error: expected })
	expect(events.at(-1)).toEqual({ type: "done" })
})

it.each(["before dispatch", "confirmed result", "uncertain result"] as const)(
	"recovers a structured action after stopping at %s",
	async (boundary) => {
		const cwd = mkdtempSync(join(tmpdir(), "clara-execution-checkpoint-"))
		const input = { steps: [step], runId: "durable", cwd }
		let dispatched = 0
		const action = async function* () {
			await Promise.resolve()
			dispatched++
			yield { type: "node:token" as const, id: step.id, text: "accepted" }
			return "confirmed output"
		}
		try {
			const first = driveExecution(input, undefined, action)
			expect((await first.next()).value).toMatchObject({ type: "node:start" })
			if (boundary !== "before dispatch") expect((await first.next()).value).toMatchObject({ type: "node:token" })
			if (boundary === "confirmed result")
				expect((await first.next()).value).toMatchObject({ type: "node:complete", output: "confirmed output" })
			await first.return(undefined)
			const events = []
			for await (const event of driveExecution({ ...input, interrupted: [step.id] }, undefined, action))
				events.push(event)
			expect(dispatched).toBe(1)
			if (boundary === "uncertain result") {
				expect(events).toContainEqual({
					type: "node:error",
					id: step.id,
					label: step.label,
					error: expect.stringContaining("not repeated") as unknown,
				})
				expect(
					readFileSync(join(cwd, ".work", orchestratorCheckpointName("durable", step.id, "")), "utf8"),
				).toContain("call:0:run")
			} else
				expect(events).toContainEqual({
					type: "node:complete",
					id: step.id,
					label: step.label,
					output: "confirmed output",
				})
		} finally {
			rmSync(cwd, { recursive: true, force: true })
		}
	},
)

it("saves an accepted result returned during cancellation and reuses it on resume", async () => {
	const cwd = mkdtempSync(join(tmpdir(), "clara-execution-cancel-result-"))
	const input = { steps: [step], runId: "cancel-result", cwd }
	const abort = new AbortController()
	let finish!: (output: string) => void
	const output = new Promise<string>((resolve) => {
		finish = resolve
	})
	let dispatched = 0
	const action = async function* () {
		dispatched++
		yield { type: "node:token" as const, id: step.id, text: "accepted" }
		return await output
	}
	try {
		const first = driveExecution(input, abort.signal, action)
		await first.next()
		await first.next()
		const next = first.next()
		await new Promise((resolve) => setImmediate(resolve))
		abort.abort()
		finish("saved during cancellation")
		expect((await next).value).toEqual({ type: "cancelled" })
		await first.next()
		const events = []
		for await (const event of driveExecution({ ...input, interrupted: [step.id] }, undefined, action))
			events.push(event)
		expect(dispatched).toBe(1)
		expect(events).toContainEqual({
			type: "node:complete",
			id: step.id,
			label: step.label,
			output: "saved during cancellation",
		})
	} finally {
		rmSync(cwd, { recursive: true, force: true })
	}
})

it.each([
	["2", 2],
	[2.5, 3],
] as const)("honors an until iteration value of %s", async (max, expected) => {
	const until = {
		id: "repeat",
		label: "Repeat",
		type: "until",
		config: { maxIterations: max, stopStepId: step.id, stopPath: "stop" },
		body: [step],
	} as unknown as ExecutionStep
	let dispatched = 0
	const events = []
	for await (const event of driveExecution({ steps: [until] }, undefined, async function* () {
		await Promise.resolve()
		dispatched++
		yield { type: "node:token", id: step.id, text: "result" }
		return '{"stop":false}'
	}))
		events.push(event)
	expect(dispatched).toBe(expected)
	expect(events).toContainEqual({
		type: "node:complete",
		id: "repeat",
		label: "Repeat",
		output: `Not approved after ${max} iterations — skipping`,
	})
})
