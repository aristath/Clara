import { afterAll, describe, expect, it } from "vitest"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Settings } from "$lib/types/settings"
import type { ExecutionTarget } from "$lib/types/playbook-execution"
import { collectNativeExecution } from "./native-execution-test-support"

const playbookCwdRoot = mkdtempSync(join(tmpdir(), "clara-playbook-permissions-"))

afterAll(() => {
	rmSync(playbookCwdRoot, { recursive: true, force: true })
})

const settings: Settings = {
	llmBaseUrl: "http://localhost:8080/v1",
	llmApiKey: "local",
	defaultModel: "test-model",
	contextSize: 0,
	workspace: "~/.clara",
	mcpServers: [],
	toolPermissions: {
		profiles: {
			chat: { default: "allow", tools: {} },
			playbooks: { default: "allow", tools: { run_shell: "deny" } },
		},
	},
}

function withTestPlaybookCwd<T extends ExecutionTarget>(target: T): T & { cwd: string } {
	return { ...target, cwd: target.cwd ?? join(playbookCwdRoot, target.id) }
}

describe("execution engine — tool permissions", () => {
	it("uses the playbooks permission profile for deterministic tool steps", async () => {
		const target: ExecutionTarget = {
			id: "tool-permission-test",
			name: "Tool Permission Test",
			steps: [
				{
					type: "tool",
					id: "shell",
					label: "Shell",
					config: { tool: "run_shell", args: { cmd: "printf should-not-run" } },
				},
			],
		}

		const events = []
		for (const event of await collectNativeExecution(withTestPlaybookCwd(target), settings)) events.push(event)

		expect(events).toContainEqual(
			expect.objectContaining({
				type: "node:error",
				id: "shell",
				error: 'Tool "run_shell" is denied for Playbooks.',
			}),
		)
	})
})
