import { modelTestClient } from "../llm/http-test-support"
import { randomUUID } from "node:crypto"
import { mkdtempSync, writeFileSync, readFileSync, existsSync, utimesSync, rmSync, renameSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import {
	pruneOrchestratorCheckpoints,
	runOrchestrator,
	type OrchestratorCheckpoint,
	type OrchestratorRuntime,
} from "./orchestrator-runner"
import { createStepControl } from "./step-control"
import * as registry from "../tools/registry"
import { stopToolJobs } from "../tools/jobs/service"
import * as shellExec from "../integrations/shell-exec"

const tempDirs: string[] = []
afterEach(() => {
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

/** In-memory checkpoint that survives across drive() calls to simulate crash + resume. */
function memCheckpoint(cache = new Map<string, string>()): OrchestratorCheckpoint & { cache: Map<string, string> } {
	return {
		cache,
		get: (k) => cache.get(k),
		delete: (k) => {
			cache.delete(k)
			return Promise.resolve()
		},
		set: (k, v) => {
			cache.set(k, v)
			return Promise.resolve()
		},
	}
}

function makeRuntime(playbookDir: string, workDir: string, checkpoint?: OrchestratorCheckpoint): OrchestratorRuntime {
	return {
		playbookDir,
		workDir,
		workspace: workDir,
		playbookId: "probe-playbook",
		runId: "probe-run",
		reasoningEffort: "medium",
		toolPermissionScope: { profile: "playbooks", settings: {} } as never,
		toolContext: {},
		mcpHandles: [],
		client: {} as never,
		model: "test-model",
		stepControl: createStepControl({ timeout: 0 }),
		stepId: "orchestrator",
		stepLabel: "orchestrator",
		loopPath: "",
		checkpoint,
	}
}

async function drive(
	playbookDir: string,
	workDir: string,
	logs?: string[],
	checkpoint?: OrchestratorCheckpoint,
): Promise<string> {
	const gen = runOrchestrator(join(playbookDir, "playbook.js"), makeRuntime(playbookDir, workDir, checkpoint))
	let r = await gen.next()
	while (!r.done) {
		if (r.value.type === "node:token") logs?.push(r.value.text)
		r = await gen.next()
	}
	return r.value
}

function setup(playbookJs: string, files: Record<string, string> = {}): { playbookDir: string; workDir: string } {
	const playbookDir = mkdtempSync(join(tmpdir(), "clara-orch-def-"))
	const workDir = mkdtempSync(join(tmpdir(), "clara-orch-work-"))
	tempDirs.push(playbookDir, workDir)
	writeFileSync(join(playbookDir, "playbook.js"), playbookJs)
	for (const [name, content] of Object.entries(files)) {
		writeFileSync(join(playbookDir, name), content)
	}
	return { playbookDir, workDir }
}

it.each([undefined, "low"])(
	"retains nested immediate tool identity until the prompt checkpoint, including reasoning override %s",
	async (reasoningEffort) => {
		const { playbookDir, workDir } = setup(`await prompt("PROMPT.md", ${JSON.stringify({ reasoningEffort })});`, {
			"PROMPT.md": "Inspect the controlled job",
		})
		const checkpoint = memCheckpoint()
		const runtime = makeRuntime(playbookDir, workDir, checkpoint)
		let requests = 0
		runtime.client = await modelTestClient(() => {
			requests++
			return Promise.resolve({
				async *[Symbol.asyncIterator]() {
					await Promise.resolve()
					const delta =
						requests === 1
							? {
									tool_calls: [
										{
											index: 0,
											id: "controlled-status",
											function: {
												name: "tool_job_status",
												arguments: '{"job_id":"missing-controlled-job"}',
											},
										},
									],
								}
							: { content: "Saved prompt output" }
					yield { choices: [{ delta }] }
				},
			})
		})
		const originalAck = registry.acknowledgeTool
		let failAck = true
		const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined)
		const ack = vi.spyOn(registry, "acknowledgeTool").mockImplementation(async (publication) => {
			expect(checkpoint.get("call:0")).toBe("Saved prompt output")
			expect(publication.name).toBe("tool_job_status")
			expect(publication.owner.runId).toBe("probe-run")
			expect(publication.callId).toBe("/orchestrator/call:0/controlled-status")
			if (failAck) throw new Error("Controlled lost acknowledgement")
			await originalAck(publication)
		})
		try {
			for (let attempt = 0; attempt < 2; attempt++) {
				const gen = runOrchestrator(join(playbookDir, "playbook.js"), runtime)
				let result = await gen.next()
				while (!result.done) result = await gen.next()
				expect(result.value).toBe("Saved prompt output")
				if (attempt === 0) {
					expect(ack).toHaveBeenCalledTimes(1)
					expect(checkpoint.get("call:0:publications")).toContain("controlled-status")
					failAck = false
				}
			}
			expect(ack).toHaveBeenCalledTimes(2)
			expect(requests).toBe(2) // Cached prompt replay makes no further model requests.
			expect(checkpoint.get("call:0:publications")).toBeUndefined()
		} finally {
			ack.mockRestore()
			warn.mockRestore()
			for (const publication of runtime.toolContext.publications ?? []) await originalAck(publication)
		}
	},
)

it("returns a native loop's final structured result to the M4 helper and replays its checkpoint without repeating children", async () => {
	const { playbookDir, workDir } = setup("")
	const path = join(workDir, "accepted-children.txt")
	writeFileSync(
		join(playbookDir, "playbook.js"),
		`await toolResult("foreach", ${JSON.stringify({
			items: ["a", "b"],
			concurrency: 1,
			body: { tool: "write_file", args: { path, content: { $loop: "item" }, append: true } },
		})});`,
	)
	const runtime = makeRuntime(playbookDir, workDir, memCheckpoint())
	runtime.runId = randomUUID()
	runtime.signal = AbortSignal.timeout(10_000)
	try {
		let saved = ""
		for (let attempt = 0; attempt < 2; attempt++) {
			const run = runOrchestrator(join(playbookDir, "playbook.js"), runtime)
			let result = await run.next()
			while (!result.done) result = await run.next()
			expect(JSON.parse(result.value)).toMatchObject({ ok: true, data: { completed: 2 } })
			expect(readFileSync(path, "utf8")).toBe("ab")
			if (attempt === 0) saved = result.value
			else expect(result.value).toBe(saved)
		}
	} finally {
		try {
			for (const publication of runtime.toolContext.publications ?? [])
				await registry.acknowledgeTool(publication)
		} finally {
			await stopToolJobs()
		}
	}
}, 20_000)

describe("runOrchestrator", () => {
	it("cancels the same retained native physical callback when its M4 caller aborts", async () => {
		const { playbookDir, workDir } = setup('await tool("run_shell", {command:"controlled pending process"})')
		const parent = new AbortController()
		const runtime = makeRuntime(playbookDir, workDir, memCheckpoint())
		runtime.runId = randomUUID()
		runtime.signal = AbortSignal.any([parent.signal, AbortSignal.timeout(10_000)])
		let signal: AbortSignal | undefined
		let started!: () => void
		const ready = new Promise<void>((resolve) => {
			started = resolve
		})
		const process = vi.spyOn(shellExec, "runCommand").mockImplementation((_command, options) => {
			signal = options.signal
			started()
			return new Promise((resolve) => {
				const cancelled = () =>
					resolve({
						stdout: "",
						stderr: "controlled cancellation",
						exitCode: null,
						timedOut: false,
						signal: null,
						cancelled: true,
					})
				if (signal?.aborted) cancelled()
				else signal?.addEventListener("abort", cancelled, { once: true })
			})
		})
		const running = (async () => {
			for await (const event of runOrchestrator(join(playbookDir, "playbook.js"), runtime)) void event
		})()
		void running.catch(() => undefined)
		try {
			await ready
			expect(signal).toBeInstanceOf(AbortSignal)
			parent.abort(new Error("Controlled M4 cancellation"))
			await expect(running).rejects.toThrow("Controlled M4 cancellation")
			await vi.waitFor(() => expect(signal?.aborted).toBe(true))
			expect(process).toHaveBeenCalledTimes(1)
		} finally {
			parent.abort()
			try {
				await vi.waitFor(async () => {
					for (const publication of runtime.toolContext.publications ?? [])
						await registry.acknowledgeTool(publication)
				})
			} finally {
				await stopToolJobs()
				process.mockRestore()
			}
		}
	}, 20_000)
	it("renders prompt contexts through Go and replays the completed prompt without another model call", async () => {
		const { playbookDir, workDir } = setup(
			`await prompt("PROMPT.md", {useTools:false, context:{name:"{{later}}",later:"α🐶",data:{rows:[0,false,null]},absent:undefined,date:new Date("2026-11-02T10:00Z")}});`,
			{ "PROMPT.md": "{{name}} {{data}} {{absent}} {{date}} {{unresolved}}" },
		)
		let calls = 0
		const runtime = makeRuntime(playbookDir, workDir, memCheckpoint())
		runtime.client = await modelTestClient(() => {
			calls++
			return {
				async *[Symbol.asyncIterator]() {
					await Promise.resolve()
					yield { choices: [{ delta: { content: "done" } }] }
				},
			}
		})

		const logs: string[] = []
		for (let attempt = 0; attempt < 2; attempt++) {
			const gen = runOrchestrator(join(playbookDir, "playbook.js"), runtime)
			let result = await gen.next()
			while (!result.done) {
				if (result.value.type === "node:token") logs.push(result.value.text)
				result = await gen.next()
			}
			expect(result.value).toBe("done")
		}
		expect(logs.join("\n")).toContain('α🐶 {"rows":[0,false,null]} , "2026-11-02T10:00:00.000Z" {{unresolved}}')
		expect(calls).toBe(1)
	})

	it("resolves step scripts from the definition dir and injects Clara env vars", async () => {
		// probe.sh lives in the definition dir; it must be found there (not in workDir),
		// and $CLARA_APP_ROOT must be injected so scripts can reference app paths.
		const { playbookDir, workDir } = setup(`const out = await run("probe.sh"); console.log(out);`, {
			"probe.sh": `#!/bin/sh\necho "approot=[$CLARA_APP_ROOT] dir=[$CLARA_DATA_DIR] cwd=$(pwd)"\n`,
		})
		const output = await drive(playbookDir, workDir)
		expect(output).toContain("approot=[")
		expect(output).not.toContain("approot=[]")
		expect(output).toContain("dir=[")
		expect(output).not.toContain("dir=[]")
		// Scripts execute with the working dir as cwd, not the definition dir.
		expect(output).toContain(`cwd=${workDir}`)
	})

	it("treats process.exit(0) as a graceful completion, not an error", async () => {
		const { playbookDir, workDir } = setup(
			`const out = await run("probe.sh"); console.log(out); process.exit(0); await run("never.sh");`,
			{ "probe.sh": `#!/bin/sh\necho ok\n` },
		)
		const output = await drive(playbookDir, workDir)
		expect(output.trim()).toBe("ok")
	})

	it("surfaces a non-zero process.exit as an error", async () => {
		const { playbookDir, workDir } = setup(`process.exit(3);`)
		await expect(drive(playbookDir, workDir)).rejects.toThrow(/exited with code 3/)
	})

	it("streams console progress as structured execution events", async () => {
		const { playbookDir, workDir } = setup(`console.log("status:", { phase: "done" }); await run("probe.sh");`, {
			"probe.sh": `#!/bin/sh\necho ok\n`,
		})
		const logs: string[] = []
		await drive(playbookDir, workDir, logs)
		expect(logs.some((l) => l.includes("status:") && l.includes('{"phase":"done"}'))).toBe(true)
	})

	it("env overrides from run() options win over injected defaults", async () => {
		const { playbookDir, workDir } = setup(
			`const out = await run("probe.sh", { env: { EXTRA: "hello" } }); console.log(out);`,
			{ "probe.sh": `#!/bin/sh\necho "extra=$EXTRA approot=[$CLARA_APP_ROOT]"\n` },
		)
		const output = await drive(playbookDir, workDir)
		expect(output).toContain("extra=hello")
		expect(output).not.toContain("approot=[]")
	})

	it("runs a script in a caller-specified cwd", async () => {
		const { playbookDir, workDir } = setup(`await run("pwd.sh", { cwd: "/tmp" });`, {
			"pwd.sh": "#!/bin/sh\npwd\n",
		})
		const output = await drive(playbookDir, workDir)
		expect(output.trim()).toBe("/tmp") // script resolved from playbookDir, executed with cwd=/tmp
	})

	it("propagates process.env edits to run() subprocesses", async () => {
		const { playbookDir, workDir } = setup(
			`process.env.PROPAGATED = "yes"; const out = await run("echo-env.sh"); console.log(out);`,
			{ "echo-env.sh": `#!/bin/sh\necho "PROPAGATED=$PROPAGATED"\n` },
		)
		const output = await drive(playbookDir, workDir)
		expect(output).toContain("PROPAGATED=yes")
	})

	it("exposes the real Node environment (no allowlist): setTimeout, fetch, Buffer", async () => {
		const { playbookDir, workDir } = setup(
			`await new Promise((r) => setTimeout(r, 1)); console.log(typeof fetch, typeof Buffer, Buffer.from("hi").toString("base64"));`,
		)
		const logs: string[] = []
		await drive(playbookDir, workDir, logs)
		expect(logs.join("\n")).toContain("function function aGk=")
	})

	describe("checkpoint / resume", () => {
		it("replays cached calls on resume, skipping their side effects", async () => {
			// count.sh appends a line every time it actually runs; on resume the cached
			// calls must NOT re-run it.
			const { playbookDir, workDir } = setup(
				`const a = await run("count.sh"); const b = await run("count.sh"); console.log("ran", a.trim(), b.trim());`,
				{ "count.sh": `#!/bin/sh\necho x >> "$WORK/counter"\nwc -l < "$WORK/counter" | tr -d ' '\n` },
			)
			const env = { WORK: workDir }
			// Run 1: fresh checkpoint, both calls execute (2 appends).
			const cp = memCheckpoint()
			const r1 = await driveEnv(playbookDir, workDir, cp, env)
			expect(readFileSync(join(workDir, "counter"), "utf8").trim().split("\n").length).toBe(2)
			expect(cp.cache.size).toBe(2)
			// Run 2: same checkpoint — both calls are replayed, count.sh must not run again.
			const r2 = await driveEnv(playbookDir, workDir, cp, env)
			expect(readFileSync(join(workDir, "counter"), "utf8").trim().split("\n").length).toBe(2)
			expect(r2).toBe(r1) // identical replayed output
		})

		it("resumes execution from the first call that had not completed", async () => {
			// Two cached calls + a third that fails on run 1 and succeeds on run 2.
			const { playbookDir, workDir } = setup(
				`await run("count.sh"); await run("count.sh"); await run("gate.sh"); console.log("finished");`,
				{
					"count.sh": `#!/bin/sh\necho x >> "$WORK/counter"\n`,
					"gate.sh": `#!/bin/sh\n[ -f "$WORK/open" ] || { echo "closed" >&2; exit 1; }\necho through\n`,
				},
			)
			const env = { WORK: workDir }
			const cp = memCheckpoint()
			// Run 1: count×2, gate.sh fails → orchestrator throws.
			await expect(driveEnv(playbookDir, workDir, cp, env)).rejects.toThrow(/exited with code 1/)
			expect(readFileSync(join(workDir, "counter"), "utf8").trim().split("\n").length).toBe(2)
			expect(cp.cache.size).toBe(2) // only the two successful calls were cached
			// Open the gate, then resume: count calls replay (counter stays 2), gate runs and passes.
			writeFileSync(join(workDir, "open"), "")
			const logs: string[] = []
			const rt = makeRuntime(playbookDir, workDir, cp)
			const gen = runOrchestrator(join(playbookDir, "playbook.js"), { ...rt, initialOutputs: env })
			let r = await gen.next()
			while (!r.done) {
				if (r.value.type === "node:token") logs?.push(r.value.text)
				r = await gen.next()
			}
			expect(readFileSync(join(workDir, "counter"), "utf8").trim().split("\n").length).toBe(2) // count replayed, not re-run
			expect(r.value.trim()).toBe("through") // gate.sh executed fresh and returned its output
			expect(logs.join("\n")).toContain("finished") // tail after the gate ran
		})
	})
})

describe("pruneOrchestratorCheckpoints", () => {
	it("removes stale checkpoints but keeps the current run's and recent ones", () => {
		const workDir = mkdtempSync(join(tmpdir(), "clara-orch-prune-"))
		tempDirs.push(workDir)
		const tenDaysAgo = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000)

		const stale = join(workDir, "orchestrator.old-run.json")
		const current = join(workDir, "orchestrator.current-run.json")
		const recent = join(workDir, "orchestrator.fresh-run.json")
		const unrelated = join(workDir, "state.json")
		const uncertain = join(workDir, "orchestrator.uncertain.json")
		const completed = join(workDir, "orchestrator.completed.json")
		const damaged = join(workDir, "orchestrator.damaged.json")
		for (const f of [stale, current, recent, unrelated]) writeFileSync(f, "{}")
		writeFileSync(uncertain, JSON.stringify({ "call:0:run": "started" }))
		writeFileSync(completed, JSON.stringify({ "call:0": "retained output" }))
		writeFileSync(damaged, "unreadable checkpoint")
		for (const f of [uncertain, completed, damaged]) utimesSync(f, tenDaysAgo, tenDaysAgo)
		// Age the stale file AND the current-run file beyond the TTL — current must survive anyway.
		utimesSync(stale, tenDaysAgo, tenDaysAgo)
		utimesSync(current, tenDaysAgo, tenDaysAgo)

		pruneOrchestratorCheckpoints(workDir, "current-run")

		expect(existsSync(stale)).toBe(false) // abandoned → swept
		expect(existsSync(current)).toBe(true) // current run → always kept, even if old
		expect(existsSync(recent)).toBe(true) // younger than TTL → kept
		expect(existsSync(unrelated)).toBe(true) // not an orchestrator checkpoint → untouched
		expect(existsSync(uncertain)).toBe(true)
		expect(existsSync(completed)).toBe(true)
		expect(existsSync(damaged)).toBe(true)
	})

	it("is a no-op when the work dir does not exist", () => {
		expect(() => pruneOrchestratorCheckpoints(join(tmpdir(), "clara-orch-missing-xyz"), "run")).not.toThrow()
	})
})

async function driveEnv(
	playbookDir: string,
	workDir: string,
	checkpoint: OrchestratorCheckpoint,
	env: Record<string, string>,
): Promise<string> {
	// Helper that exposes a WORK env var to run() scripts via a wrapper playbook already on disk.
	const rt = makeRuntime(playbookDir, workDir, checkpoint)
	// Inject env by pre-seeding initialOutputs (becomes process.env in the orchestrator,
	// which propagates to run() subprocesses).
	const gen = runOrchestrator(join(playbookDir, "playbook.js"), { ...rt, initialOutputs: env })
	let r = await gen.next()
	while (!r.done) {
		r = await gen.next()
	}
	return r.value
}

it("provides the playbook identity", async () => {
	const logs: string[] = []
	const { playbookDir, workDir } = setup(
		'console.log(playbook.id, playbook.dir, playbook.cwd, playbook.runId); await run("echo.sh")',
		{
			"echo.sh": "printf done",
		},
	)
	expect(await drive(playbookDir, workDir, logs)).toBe("done")
	expect(logs.join("\n")).toContain(`probe-playbook ${playbookDir} ${workDir} probe-run`)
})

it("does not repeat an uncertain run call after reopening its existing checkpoint", async () => {
	const { DurableRunState } = await import("./durable-run-state")
	const { playbookDir, workDir } = setup('await run("effect.sh")', {
		"effect.sh": 'echo effect >> "$WORK/counter"; printf done',
	})
	const file = join(workDir, "orchestrator.probe-run.json")
	const state = await DurableRunState.open(file)
	await state.set("call:0:run", "started")
	writeFileSync(join(workDir, "counter"), "effect\n")
	const reopened = await DurableRunState.open(file)
	await expect(driveEnv(playbookDir, workDir, reopened, { WORK: workDir })).rejects.toThrow(
		/uncertain result.*not repeated/,
	)
	expect(readFileSync(join(workDir, "counter"), "utf8")).toBe("effect\n")
})
it("does not admit a shell call until its checkpoint start is saved", async () => {
	const { playbookDir, workDir } = setup('await run("effect.sh")', { "effect.sh": 'echo effect >> "$WORK/counter"' })
	const cp = memCheckpoint()
	cp.set = () => Promise.reject(new Error("Checkpoint unavailable"))
	await expect(driveEnv(playbookDir, workDir, cp, { WORK: workDir })).rejects.toThrow("Checkpoint unavailable")
	expect(existsSync(join(workDir, "counter"))).toBe(false)
})
it("retains completed shell output when removing its start marker needs repair", async () => {
	const { playbookDir, workDir } = setup('await run("effect.sh")', {
		"effect.sh": 'echo effect >> "$WORK/counter"; printf accepted',
	})
	const cp = memCheckpoint()
	cp.delete = () => Promise.reject(new Error("Checkpoint cleanup unavailable"))
	const warning = vi.spyOn(console, "warn").mockImplementation(() => undefined)
	try {
		expect(await driveEnv(playbookDir, workDir, cp, { WORK: workDir })).toBe("accepted")
		expect(await driveEnv(playbookDir, workDir, cp, { WORK: workDir })).toBe("accepted")
		expect(readFileSync(join(workDir, "counter"), "utf8")).toBe("effect\n")
		expect(warning).toHaveBeenCalled()
	} finally {
		warning.mockRestore()
	}
})

it("does not repeat a model request whose result was lost before checkpointing", async () => {
	const { DurableRunState } = await import("./durable-run-state")
	const { playbookDir, workDir } = setup('await prompt("PROMPT.md", {useTools:false})', { "PROMPT.md": "do work" })
	const file = join(workDir, "checkpoint.json")
	const checkpoint = await DurableRunState.open(file)
	await checkpoint.set("call:0:run", "started")
	const runtime = makeRuntime(playbookDir, workDir, await DurableRunState.open(file))
	let requests = 0
	runtime.client = await modelTestClient(() => {
		requests++
		return {
			async *[Symbol.asyncIterator]() {
				await Promise.resolve()
				yield { choices: [{ delta: { content: "duplicate" } }] }
			},
		}
	})
	const execute = async () => {
		for await (const event of runOrchestrator(join(playbookDir, "playbook.js"), runtime)) void event
	}
	await expect(execute()).rejects.toMatchObject({
		outcomeUnknown: true,
		message: expect.stringContaining("not repeated") as unknown,
	})
	expect(requests).toBe(0)
	expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ "call:0:run": "started" })
})

it("retains a returned model output through unavailable checkpoint storage without issuing it again", async () => {
	const { DurableRunState } = await import("./durable-run-state")
	const { playbookDir, workDir } = setup('await prompt("PROMPT.md", {useTools:false})', { "PROMPT.md": "do work" })
	const checkpoint = await DurableRunState.open(join(workDir, "checkpoint.json"))
	const runtime = makeRuntime(playbookDir, workDir, checkpoint)
	let requests = 0,
		blocked = false
	const restore = () => {
		if (!blocked) return
		rmSync(workDir)
		renameSync(`${workDir}.held`, workDir)
		blocked = false
	}
	const warning = vi.spyOn(console, "warn").mockImplementation(restore)
	runtime.client = await modelTestClient(() => {
		requests++
		return {
			async *[Symbol.asyncIterator]() {
				await Promise.resolve()
				yield { choices: [{ delta: { content: "retained output" } }] }
				renameSync(workDir, `${workDir}.held`)
				writeFileSync(workDir, "temporarily unavailable")
				blocked = true
			},
		}
	})
	try {
		const run = runOrchestrator(join(playbookDir, "playbook.js"), runtime)
		let result = await run.next()
		while (!result.done) result = await run.next()
		expect(result.value).toBe("retained output")
		expect(requests).toBe(1)
		expect(warning).toHaveBeenCalled()
		expect((await DurableRunState.open(join(workDir, "checkpoint.json"))).get("call:0")).toBe("retained output")
	} finally {
		restore()
		warning.mockRestore()
	}
}, 10000)

it("retains a script failure while its event consumer is paused, then reports it on advance", async () => {
	const { playbookDir, workDir } = setup(
		'console.log("before"); await Promise.resolve(); throw new Error("script failed")',
	)
	const run = runOrchestrator(join(playbookDir, "playbook.js"), makeRuntime(playbookDir, workDir))
	expect((await run.next()).value).toMatchObject({
		type: "node:token",
		text: expect.stringContaining("before") as unknown,
	})
	await new Promise((resolve) => setImmediate(resolve))
	await expect(run.next()).rejects.toThrow("script failed")
})

it("settles an accepted script helper and checkpoints its result before closing the host", async () => {
	const { playbookDir, workDir } = setup('console.log("before"); await prompt("PROMPT.md",{useTools:false})', {
		"PROMPT.md": "do work",
	})
	const checkpoint = memCheckpoint()
	const runtime = makeRuntime(playbookDir, workDir, checkpoint)
	let finish!: () => void
	const accepted = new Promise<void>((resolve) => {
		finish = resolve
	})
	let requests = 0,
		closed = false
	runtime.client = await modelTestClient(() => {
		requests++
		return {
			async *[Symbol.asyncIterator]() {
				await accepted
				yield { choices: [{ delta: { content: "saved output" } }] }
			},
		}
	})
	const run = runOrchestrator(join(playbookDir, "playbook.js"), runtime)
	try {
		expect((await run.next()).value).toMatchObject({ type: "node:token" })
		const closing = run.return("").then(() => {
			closed = true
		})
		await vi.waitFor(() => expect(requests).toBe(1))
		expect(closed).toBe(false)
		finish()
		await closing
		expect(checkpoint.get("call:0")).toBe("saved output")
		expect(requests).toBe(1)
	} finally {
		finish()
		await run.return("")
	}
})

it("can retry a prompt after repairing a template that failed before model dispatch", async () => {
	const { playbookDir, workDir } = setup('await prompt("PROMPT.md",{useTools:false})')
	const checkpoint = memCheckpoint()
	const runtime = makeRuntime(playbookDir, workDir, checkpoint)
	let requests = 0
	runtime.client = await modelTestClient(() => {
		requests++
		return {
			async *[Symbol.asyncIterator]() {
				await Promise.resolve()
				yield { choices: [{ delta: { content: "repaired" } }] }
			},
		}
	})
	const driveRuntime = async () => {
		const run = runOrchestrator(join(playbookDir, "playbook.js"), runtime)
		let result = await run.next()
		while (!result.done) result = await run.next()
		return result.value
	}
	await expect(driveRuntime()).rejects.toMatchObject({ code: "ENOENT" })
	expect(requests).toBe(0)
	expect(checkpoint.get("call:0:run")).toBeUndefined()
	writeFileSync(join(playbookDir, "PROMPT.md"), "repaired template")
	expect(await driveRuntime()).toBe("repaired")
	expect(requests).toBe(1)
})
