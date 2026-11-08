import { afterAll, describe, expect, it, vi } from "vitest"
import { mkdtempSync, rmSync, writeFileSync, existsSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"
import type { ExecutionEvent, ExecutionTarget } from "$lib/types/playbook-execution"
import { collectNativeExecution } from "./native-execution-test-support"
import type { Settings } from "$lib/types/settings"

const settings: Settings = {
	llmBaseUrl: "http://localhost:8080/v1",
	llmApiKey: "local",
	defaultModel: "test-model",
	contextSize: 0,
	workspace: "~/.clara",
	mcpServers: [],
}

const playbookCwdRoot = mkdtempSync(join(tmpdir(), "clara-playbook-cwd-"))

afterAll(() => {
	rmSync(playbookCwdRoot, { recursive: true, force: true })
})

function withTestPlaybookCwd<T extends ExecutionTarget>(target: T): T & { cwd: string } {
	return { ...target, cwd: target.cwd ?? join(playbookCwdRoot, target.id) }
}

describe("execution engine — step types", () => {
	it("normalizes JSON output from shell steps", async () => {
		const target: ExecutionTarget = {
			id: "shell-json-output-test",
			name: "Shell JSON Output Test",
			steps: [
				{
					type: "shell",
					id: "read",
					label: "Read",
					config: { command: 'printf "%s" "{a: 1,}"', outputType: "json" },
				},
			],
		}

		const events = []
		for (const event of await collectNativeExecution(withTestPlaybookCwd(target), settings, {
			reasoningEffort: "medium",
		}))
			events.push(event)

		expect(events).toContainEqual(
			expect.objectContaining({
				type: "node:complete",
				id: "read",
				output: '{"a":1}',
			}),
		)
	})

	it("does not path-expand substituted shell output data", async () => {
		const target: ExecutionTarget = {
			id: "shell-data-path-test",
			name: "Shell Data Path Test",
			steps: [
				{
					type: "shell",
					id: "data",
					label: "Data",
					config: { command: 'printf "%s" "@""/literal-data"' },
				},
				{
					type: "shell",
					id: "echo",
					label: "Echo",
					config: { command: 'printf "%s" "{{data.output}}"' },
				},
			],
		}

		const events = []
		for (const event of await collectNativeExecution(withTestPlaybookCwd(target), settings)) events.push(event)

		expect(events).toContainEqual(
			expect.objectContaining({
				type: "node:complete",
				id: "echo",
				output: "@/literal-data",
			}),
		)
	})

	it("exposes the shared assistant data directory to shell steps", async () => {
		const target: ExecutionTarget = {
			id: "shell-env-test",
			name: "Shell Env Test",
			steps: [
				{
					type: "shell",
					id: "env",
					label: "Env",
					config: { command: 'printf "%s" "$CLARA_DATA_DIR"' },
				},
			],
		}

		const events = []
		for (const event of await collectNativeExecution(withTestPlaybookCwd(target), settings)) events.push(event)

		expect(events).toContainEqual(
			expect.objectContaining({
				type: "node:complete",
				id: "env",
				output: `${homedir()}/.clara`,
			}),
		)
	})

	it("runs deterministic tool steps without an LLM turn", async () => {
		const workspace = mkdtempSync(join(tmpdir(), "assistant-tool-step-"))
		const samplePath = join(workspace, "sample.txt")
		try {
			writeFileSync(samplePath, "hello from tool step", "utf-8")
			const target: ExecutionTarget = {
				id: "tool-step-test",
				name: "Tool Step Test",
				steps: [
					{
						type: "tool",
						id: "read",
						label: "Read",
						config: {
							tool: "read_file",
							args: { path: "{{source.output}}" },
						},
					},
				],
			}

			const events = []
			for (const event of await collectNativeExecution(
				withTestPlaybookCwd(target),
				{ ...settings, workspace },
				{ initialOutputs: { source: samplePath } },
			))
				events.push(event)

			expect(events).toContainEqual(
				expect.objectContaining({
					type: "node:complete",
					id: "read",
					output: "hello from tool step",
				}),
			)
		} finally {
			rmSync(workspace, { recursive: true, force: true })
		}
	})

	it("expands playbook working-directory shorthands in shell steps", async () => {
		const target = withTestPlaybookCwd({
			id: "playbook-cwd-test",
			name: "Playbook CWD Test",
			steps: [
				{
					type: "shell",
					id: "paths",
					label: "Paths",
					config: {
						command:
							'printf "%s" "PLAYBOOK_CWD/latest.json|Playbook_CWD()/state.json|Playbook_CWD(\'other-playbook\')/data.json|@/identity/SOUL.md"',
					},
				},
			],
		} satisfies ExecutionTarget)

		const events = []
		for (const event of await collectNativeExecution(target, settings)) events.push(event)

		expect(events).toContainEqual(
			expect.objectContaining({
				type: "node:complete",
				id: "paths",
				output: `${target.cwd}/latest.json|${target.cwd}/state.json|${homedir()}/.clara/playbooks/artifacts/other-playbook/data.json|${homedir()}/.clara/identity/SOUL.md`,
			}),
		)
	})

	it("substitutes shell templates before expanding Playbook_CWD()", async () => {
		const target = withTestPlaybookCwd({
			id: "playbook-cwd-template-test",
			name: "Playbook CWD Template Test",
			steps: [
				{
					type: "shell",
					id: "other",
					label: "Other",
					config: { command: 'printf "%s" "other-playbook"' },
				},
				{
					type: "shell",
					id: "path",
					label: "Path",
					config: {
						command: 'printf "%s" "Playbook_CWD(\'{{other.output}}\')/data.json"',
					},
				},
			],
		} satisfies ExecutionTarget)

		const events = []
		for (const event of await collectNativeExecution(target, settings)) events.push(event)

		expect(events).toContainEqual(
			expect.objectContaining({
				type: "node:complete",
				id: "path",
				output: `${homedir()}/.clara/playbooks/artifacts/other-playbook/data.json`,
			}),
		)
	})

	it("creates and uses the playbook cwd when a shell step has no cwd", async () => {
		const target = withTestPlaybookCwd({
			id: "playbook-cwd-dir-test",
			name: "Playbook CWD Dir Test",
			steps: [
				{
					type: "shell",
					id: "cwd",
					label: "CWD",
					config: {
						command: 'printf "%s|%s" "$PWD" "$(test -d .work && printf yes)"',
					},
				},
			],
		} satisfies ExecutionTarget)

		const events = []
		for (const event of await collectNativeExecution(target, settings)) events.push(event)

		expect(events).toContainEqual(
			expect.objectContaining({
				type: "node:complete",
				id: "cwd",
				output: `${target.cwd}|yes`,
			}),
		)
	})

	it("emits a step error when a whole step exceeds its timeout", async () => {
		const target: ExecutionTarget = {
			id: "timeout-test",
			name: "Timeout Test",
			steps: [
				{
					type: "shell",
					id: "slow",
					label: "Slow Step",
					timeout: 1,
					config: { command: "sleep 2 && echo late", timeout: 5 },
				},
				{
					type: "shell",
					id: "after",
					label: "After Step",
					config: { command: "echo should-not-run" },
				},
			],
		}

		const events = []
		for (const event of await collectNativeExecution(withTestPlaybookCwd(target), settings)) events.push(event)

		expect(events).toContainEqual({
			type: "node:error",
			id: "slow",
			label: "Slow Step",
			error: "Step timed out after 1s",
		})
		expect(events.some((event) => event.type === "node:start" && event.id === "after")).toBe(false)
		expect(events.at(-1)).toEqual({ type: "done" })
	})

	it("emits a step error when a shell command exits non-zero", async () => {
		const target: ExecutionTarget = {
			id: "shell-exit-test",
			name: "Shell Exit Test",
			steps: [
				{
					type: "shell",
					id: "fail",
					label: "Failing Shell Step",
					config: { command: 'printf "before\\n"; printf "bad\\n" 1>&2; exit 7' },
				},
				{
					type: "shell",
					id: "after",
					label: "After Step",
					config: { command: "echo should-not-run" },
				},
			],
		}

		const events: ExecutionEvent[] = []
		for (const event of await collectNativeExecution(withTestPlaybookCwd(target), settings)) events.push(event)

		expect(events).toContainEqual({
			type: "node:error",
			id: "fail",
			label: "Failing Shell Step",
			error: "Shell command exited with code 7",
		})
		expect(
			events.some(
				(event) => event.type === "node:token" && event.id === "fail" && event.text.includes("[exit 7]"),
			),
		).toBe(true)
		expect(events.some((event) => event.type === "node:start" && event.id === "after")).toBe(false)
		expect(events.some((event) => event.type === "node:complete" && event.id === "fail")).toBe(false)
		expect(events.at(-1)).toEqual({ type: "done" })
	})
})

it("cancels actual playbook shell work before completing the run", async () => {
	const root = mkdtempSync(join(tmpdir(), "clara-playbook-shell-cancel-")),
		ready = join(root, "ready"),
		late = join(root, "late"),
		controller = new AbortController()
	const target: ExecutionTarget = {
		id: "cancel-shell",
		name: "Cancel shell",
		cwd: root,
		steps: [
			{
				type: "shell",
				id: "work",
				label: "Work",
				config: {
					command: `python3 -c 'import signal,time;from pathlib import Path;signal.signal(signal.SIGTERM,signal.SIG_IGN);Path("${ready}").touch();time.sleep(1);Path("${late}").touch()'`,
				},
			},
		],
	}
	const events: ExecutionEvent[] = []
	const work = (async () => {
		for (const event of await collectNativeExecution(target, settings, { signal: controller.signal }))
			events.push(event)
	})()
	try {
		await vi.waitFor(() => expect(existsSync(ready)).toBe(true))
		controller.abort(new Error("Stop this playbook"))
		await work
		await new Promise((resolve) => setTimeout(resolve, 1100))
		expect(existsSync(late)).toBe(false)
		expect(events.some((event) => event.type === "node:complete" && event.id === "work")).toBe(false)
	} finally {
		controller.abort()
		await work
		rmSync(root, { recursive: true, force: true })
	}
}, 10000)

it("does not mark a signal-terminated shell step complete", async () => {
	const target: ExecutionTarget = {
		id: "signal-shell",
		name: "Signal shell",
		steps: [{ type: "shell", id: "work", label: "Work", config: { command: "kill -TERM $$" } }],
	}
	const events: ExecutionEvent[] = []
	for (const event of await collectNativeExecution(withTestPlaybookCwd(target), settings)) events.push(event)
	expect(events.some((event) => event.type === "node:error" && event.id === "work")).toBe(true)
	expect(events.some((event) => event.type === "node:complete" && event.id === "work")).toBe(false)
})
