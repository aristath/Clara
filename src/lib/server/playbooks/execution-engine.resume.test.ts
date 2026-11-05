import { orchestratorCheckpointName } from "./orchestrator-runner"
import { afterAll, describe, expect, it } from "vitest"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { executeExecutionTarget, type ExecutionTarget } from "./execution-engine"
import type { Settings } from "$lib/types/settings"

const settings: Settings = {
	llmBaseUrl: "http://localhost:8080/v1",
	llmApiKey: "local",
	defaultModel: "test-model",
	contextSize: 0,
	workspace: "~/.clara",
	mcpServers: [],
}

const playbookCwdRoot = mkdtempSync(join(tmpdir(), "clara-resume-playbook-cwd-"))

afterAll(() => {
	rmSync(playbookCwdRoot, { recursive: true, force: true })
})

function withTestPlaybookCwd<T extends ExecutionTarget>(target: T): T & { cwd: string } {
	return { ...target, cwd: target.cwd ?? join(playbookCwdRoot, target.id) }
}

describe("execution engine — resume", () => {
	it("keeps final helper output replayable until the completed event is acknowledged, even after workspace cleanup", async () => {
		const cwd = join(playbookCwdRoot, "cleanup-resume")
		mkdirSync(cwd)
		writeFileSync(
			join(cwd, "playbook.js"),
			`
const fs = require("node:fs"), path = require("node:path");
const dir = path.join(playbook.cwd, playbook.runId);
fs.mkdirSync(dir, {recursive:true});
await run("result.mjs", {cwd:dir, env:{COUNTER:path.join(playbook.cwd,"counter")}});
fs.rmSync(dir, {recursive:true,force:true});
`,
		)
		writeFileSync(
			join(cwd, "result.mjs"),
			`
import {appendFileSync, writeFileSync} from "node:fs";
appendFileSync(process.env.COUNTER,"x");
writeFileSync("result.json",'{"images":["seed"]}');
console.log('{"images":["seed"]}');
`,
		)
		const target: ExecutionTarget = {
			id: "cleanup-resume",
			name: "Cleanup resume",
			cwd,
			playbookDir: cwd,
			steps: [
				{ id: "orchestrator", label: "Orchestrator", type: "orchestrator", config: { file: "playbook.js" } },
			],
		}
		const invoke = () =>
			executeExecutionTarget(target, settings, undefined, undefined, "medium", undefined, {
				runId: "stable-run",
			})
		const checkpoint = join(cwd, ".work", orchestratorCheckpointName("stable-run", "orchestrator", ""))
		const first = invoke()
		let event = await first.next()
		while (!event.done && event.value.type !== "node:complete") event = await first.next()
		expect(event.value).toMatchObject({ type: "node:complete", output: '{"images":["seed"]}\n' })
		expect(existsSync(join(cwd, "stable-run"))).toBe(false)
		expect(existsSync(checkpoint)).toBe(true)
		// End the consumer at the exact crash boundary, before it can acknowledge
		// this completion. Restarting must recover the output without recreating it.
		await first.return(undefined)
		const resumed = []
		for await (const item of invoke()) resumed.push(item)
		expect(resumed).toContainEqual(
			expect.objectContaining({ type: "node:complete", output: '{"images":["seed"]}\n' }),
		)
		expect(readFileSync(join(cwd, "counter"), "utf8")).toBe("x")
		expect(existsSync(checkpoint)).toBe(false)
		expect(existsSync(join(cwd, "stable-run"))).toBe(false)
	})

	it("skips a completed step during resume and reuses its output downstream", async () => {
		const target: ExecutionTarget = {
			id: "resume-test",
			name: "Resume Test",
			steps: [
				{
					type: "shell",
					id: "fetch",
					label: "Fetch",
					config: { command: "exit 99" },
				},
				{
					type: "shell",
					id: "read",
					label: "Read",
					config: { command: 'printf "%s" "{{fetch.output}} + resumed"' },
				},
			],
		}

		const events = []
		for await (const event of executeExecutionTarget(
			withTestPlaybookCwd(target),
			settings,
			undefined,
			undefined,
			"medium",
			{ completedOutputs: new Map([["fetch", "cached result"]]) },
		))
			events.push(event)

		expect(events.some((event) => event.type === "node:start" && event.id === "fetch")).toBe(false)
		expect(events).toContainEqual(
			expect.objectContaining({
				type: "node:complete",
				id: "read",
				output: "cached result + resumed",
			}),
		)
		expect(events.some((event) => event.type === "node:error" && event.id === "fetch")).toBe(false)
	})

	it("prefers restored completed output over top-level durable state", async () => {
		const workspace = mkdtempSync(join(tmpdir(), "assistant-state-output-"))
		const playbookDir = join(workspace, "playbooks/artifacts/demo")
		const statePath = join(playbookDir, "state.json")
		try {
			mkdirSync(playbookDir, { recursive: true })
			writeFileSync(statePath, JSON.stringify({ fetch: "done" }), "utf-8")

			const target: ExecutionTarget = {
				id: "state-output-test",
				name: "State Output Test",
				statePath,
				steps: [
					{ type: "shell", id: "fetch", label: "Fetch", config: { command: "exit 99" } },
					{
						type: "shell",
						id: "read",
						label: "Read",
						config: { command: 'printf "%s" "{{fetch.output}} + resumed"' },
					},
				],
			}

			const events = []
			for await (const event of executeExecutionTarget(
				withTestPlaybookCwd(target),
				{ ...settings, workspace },
				undefined,
				undefined,
				"medium",
				{ completedOutputs: new Map([["fetch", "cached result"]]) },
			))
				events.push(event)

			expect(events.some((event) => event.type === "node:start" && event.id === "fetch")).toBe(false)
			expect(events).toContainEqual(
				expect.objectContaining({
					type: "node:complete",
					id: "read",
					output: "cached result + resumed",
				}),
			)
			expect(existsSync(statePath)).toBe(false)
		} finally {
			rmSync(workspace, { recursive: true, force: true })
		}
	})

	it("reuses a completed condition answer during resume and runs the selected branch", async () => {
		const target: ExecutionTarget = {
			id: "condition-resume-test",
			name: "Condition Resume Test",
			steps: [
				{
					type: "condition",
					id: "gate",
					label: "Gate",
					config: { question: "Should the yes branch run?" },
					yes: [{ type: "shell", id: "yes-branch", label: "Yes Branch", config: { command: "printf yes" } }],
					no: [{ type: "shell", id: "no-branch", label: "No Branch", config: { command: "printf no" } }],
				},
			],
		}

		const events = []
		for await (const event of executeExecutionTarget(
			withTestPlaybookCwd(target),
			settings,
			undefined,
			undefined,
			"medium",
			{ completedOutputs: new Map([["gate", "yes"]]) },
		))
			events.push(event)

		expect(events.some((event) => event.type === "node:start" && event.id === "gate")).toBe(false)
		expect(events).toContainEqual(
			expect.objectContaining({
				type: "node:complete",
				id: "yes-branch",
				output: "yes",
			}),
		)
		expect(events.some((event) => event.type === "node:start" && event.id === "no-branch")).toBe(false)
	})
})

it("does not replay commands when an interrupted orchestrator checkpoint is unavailable", async () => {
	const root = mkdtempSync(join(tmpdir(), "clara-missing-orchestrator-")),
		marker = join(root, "effect")
	try {
		writeFileSync(join(root, "playbook.js"), `await run("effect.sh")`)
		writeFileSync(join(root, "effect.sh"), `touch '${marker}'`)
		const target: ExecutionTarget = {
			id: "missing-checkpoint",
			name: "Missing checkpoint",
			cwd: root,
			playbookDir: root,
			steps: [{ id: "work", label: "Work", type: "orchestrator", config: { file: "playbook.js" } }],
		}
		const events = []
		for await (const event of executeExecutionTarget(
			target,
			settings,
			undefined,
			undefined,
			undefined,
			{ completedOutputs: new Map(), interruptedSteps: new Set(["work"]) },
			{ runId: "interrupted-run" },
		))
			events.push(event)
		expect(events.some((event) => event.type === "node:error" && event.id === "work")).toBe(true)
		expect(existsSync(marker)).toBe(false)
	} finally {
		rmSync(root, { recursive: true, force: true })
	}
})
it("keeps different orchestrator steps' saved outputs independent on resume", async () => {
	const root = mkdtempSync(join(tmpdir(), "clara-orchestrator-scopes-"))
	try {
		writeFileSync(join(root, "first.js"), `await run("first.sh")`)
		writeFileSync(join(root, "second.js"), `await run("second.sh")`)
		writeFileSync(join(root, "first.sh"), `printf first >> counter; printf first`)
		writeFileSync(join(root, "second.sh"), `printf second >> counter; printf second`)
		const target: ExecutionTarget = {
			id: "scoped-checkpoints",
			name: "Scoped checkpoints",
			cwd: root,
			playbookDir: root,
			steps: [
				{ id: "first", label: "First", type: "orchestrator", config: { file: "first.js" } },
				{ id: "second", label: "Second", type: "orchestrator", config: { file: "second.js" } },
			],
		}
		const first = executeExecutionTarget(target, settings, undefined, undefined, undefined, undefined, {
			runId: "scope-run",
		})
		let event = await first.next()
		while (!event.done && event.value.type !== "node:complete") event = await first.next()
		expect(event.value).toMatchObject({ id: "first", type: "node:complete", output: "first" })
		await first.return(undefined)
		const events = []
		for await (const item of executeExecutionTarget(
			target,
			settings,
			undefined,
			undefined,
			undefined,
			{ completedOutputs: new Map([["first", "first"]]) },
			{ runId: "scope-run" },
		))
			events.push(item)
		expect(events).toContainEqual(
			expect.objectContaining({ type: "node:complete", id: "second", output: "second" }),
		)
		expect(readFileSync(join(root, "counter"), "utf8")).toBe("firstsecond")
	} finally {
		rmSync(root, { recursive: true, force: true })
	}
})

it("resumes a shell closed at its start banner without treating it as an accepted effect", async () => {
	const cwd = join(playbookCwdRoot, "undispatched-shell")
	const target: ExecutionTarget = {
		id: "undispatched-shell",
		name: "Undispatched shell",
		cwd,
		steps: [{ id: "work", label: "Work", type: "shell", config: { command: "printf x >> counter; printf done" } }],
	}
	const options = { runId: "undispatched-run" }
	const first = executeExecutionTarget(target, settings, undefined, undefined, undefined, undefined, options)
	expect((await first.next()).value).toMatchObject({ type: "node:start" })
	expect((await first.next()).value).toMatchObject({ type: "node:token" })
	await first.return(undefined)
	expect(existsSync(join(cwd, "counter"))).toBe(false)
	const events = []
	for await (const event of executeExecutionTarget(
		target,
		settings,
		undefined,
		undefined,
		undefined,
		{ completedOutputs: new Map(), interruptedSteps: new Set(["work"]) },
		options,
	))
		events.push(event)
	expect(events).toContainEqual({ type: "node:complete", id: "work", label: "Work", output: "done" })
	expect(readFileSync(join(cwd, "counter"), "utf8")).toBe("x")
})
