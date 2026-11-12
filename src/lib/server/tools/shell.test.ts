import { describe, expect, it } from "vitest"
import { CLARA_DIR } from "../core/paths"
import { testCoreAppRoot } from "../../../server/test-core-owner"
import { executionEffect } from "../core/execution-client"
import { callTestTool } from "./native-tool-test-support"
import type { ToolResult } from "./types"

function shellEffects() {
	const reply = executionEffect<{ calls: { input: { effect: Record<string, unknown> } }[] }>("jobProvider", {
		command: "list",
	})
	return reply.calls.map((call) => call.input.effect).filter((effect) => effect?.kind === "shell")
}

describe("native run_shell", () => {
	it("passes the Clara runtime environment to the actual native shell", async () => {
		const command = `printf '%s\\n' "$CLARA_USER_ID" "$CLARA_DATA_DIR" "$CLARA_APP_ROOT"`
		const result = (await callTestTool("run_shell", { command, cwd: "/tmp", timeout: 1 })) as ToolResult
		expect(result.data).toMatchObject({ stdout: `user-1\n${CLARA_DIR}\n${testCoreAppRoot(CLARA_DIR)}\n`, exitCode: 0 })
		expect(shellEffects()).toEqual([
			{
				kind: "shell",
				command,
				cwd: "/tmp",
				timeoutMs: 1000,
				env: { CLARA_USER_ID: "user-1", CLARA_DATA_DIR: CLARA_DIR, CLARA_APP_ROOT: testCoreAppRoot(CLARA_DIR) },
			},
		])
	})

	it("clamps run_shell timeout seconds before passing milliseconds to exec", async () => {
		await callTestTool("run_shell", { command: "true", timeout: -1 })
		await callTestTool("run_shell", { command: "true", timeout: 5000 })
		const effects = shellEffects()
		expect(effects).toHaveLength(2)
		expect(effects[0].timeoutMs).toBeUndefined()
		expect(effects[1].timeoutMs).toBe(3600_000)
	})

	it("rejects non-string commands before execution", async () => {
		await expect(callTestTool("run_shell", { command: { cmd: "true" } })).rejects.toThrow()
		expect(shellEffects()).toEqual([])
	})

	it("accepts numeric timeout strings and rejects partial numbers before execution", async () => {
		await callTestTool("run_shell", { command: "true", timeout: "30" })
		expect(shellEffects()).toMatchObject([{ command: "true", timeoutMs: 30_000 }])
		await expect(callTestTool("run_shell", { command: "true", timeout: "30seconds" })).rejects.toThrow()
		expect(shellEffects()).toHaveLength(1)
	})
})
