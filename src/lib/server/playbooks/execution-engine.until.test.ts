import { afterAll, describe, expect, it } from "vitest"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { ExecutionTarget } from "$lib/types/playbook-execution"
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

const playbookCwdRoot = mkdtempSync(join(tmpdir(), "clara-until-playbook-cwd-"))

afterAll(() => {
	rmSync(playbookCwdRoot, { recursive: true, force: true })
})

function withTestPlaybookCwd<T extends ExecutionTarget>(target: T): T & { cwd: string } {
	return { ...target, cwd: target.cwd ?? join(playbookCwdRoot, target.id) }
}

describe("execution engine — until steps", () => {
	it("stops an until step on a deterministic JSON condition", async () => {
		const dir = mkdtempSync(join(tmpdir(), "assistant-until-stop-"))
		const counterPath = join(dir, "count.txt")
		try {
			const bumpCommand = `node -e 'const fs=require("fs");const p=${JSON.stringify(counterPath)};const n=fs.existsSync(p)?Number(fs.readFileSync(p,"utf8"))+1:1;fs.writeFileSync(p,String(n));console.log(JSON.stringify({attempt:n,previous:{{validate.valid.json?}}}))'`
			const validateCommand = `node -e 'const fs=require("fs");const n=Number(fs.readFileSync(${JSON.stringify(counterPath)},"utf8"));console.log(JSON.stringify({valid:n>=2,attempt:n}))'`
			const target: ExecutionTarget = {
				id: "until-stop-test",
				name: "Until Stop Test",
				steps: [
					{
						type: "until",
						id: "retry",
						label: "Retry",
						config: { maxIterations: 5, stopStepId: "validate", stopPath: "valid", stopEquals: true },
						body: [
							{
								type: "shell",
								id: "bump",
								label: "Bump",
								config: { command: bumpCommand, outputType: "json" },
							},
							{
								type: "shell",
								id: "validate",
								label: "Validate",
								config: { command: validateCommand, outputType: "json" },
							},
						],
					},
					{
						type: "shell",
						id: "after",
						label: "After",
						config: { command: 'printf "%s" "{{validate.attempt}}"' },
					},
				],
			}

			const events = []
			for (const event of await collectNativeExecution(withTestPlaybookCwd(target), settings)) events.push(event)

			expect(events.filter((event) => event.type === "node:start" && event.id === "bump")).toHaveLength(2)
			expect(events).toContainEqual(
				expect.objectContaining({
					type: "node:complete",
					id: "retry",
					output: "Approved",
				}),
			)
			expect(events).toContainEqual(
				expect.objectContaining({
					type: "node:complete",
					id: "after",
					output: "2",
				}),
			)
		} finally {
			rmSync(dir, { recursive: true, force: true })
		}
	})

	it("stops downstream steps when an until body step fails", async () => {
		const target: ExecutionTarget = {
			id: "until-error-test",
			name: "Until Error Test",
			steps: [
				{
					type: "until",
					id: "retry",
					label: "Retry",
					config: { condition: "Is it done?", maxIterations: 3 },
					body: [{ type: "shell", id: "fail", label: "Fail", config: { command: "exit 9" } }],
				},
				{ type: "shell", id: "after", label: "After", config: { command: "echo should-not-run" } },
			],
		}

		const events = []
		for (const event of await collectNativeExecution(withTestPlaybookCwd(target), settings)) events.push(event)

		expect(events).toContainEqual(
			expect.objectContaining({
				type: "node:error",
				id: "fail",
				loopPath: "retry[0]",
			}),
		)
		expect(events).toContainEqual(
			expect.objectContaining({
				type: "node:error",
				id: "retry",
				error: "Child step failed in iteration 1",
			}),
		)
		expect(events.some((event) => event.type === "node:start" && event.id === "after")).toBe(false)
		expect(events.some((event) => event.type === "node:complete" && event.id === "retry")).toBe(false)
	})
})
