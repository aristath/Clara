import { beforeEach, describe, expect, it, vi } from "vitest"
import { ASSISTANT_DIR } from "../core/paths"

const runCommandMock = vi.hoisted(() => vi.fn(async () => ({
	stdout: "ok\n",
	stderr: "",
	exitCode: 0,
	timedOut: false,
	signal: null,
})))

vi.mock("../integrations/shell-exec", () => ({
	runCommand: runCommandMock,
}))

vi.mock("../core/users", () => ({
	currentUserId: () => "user-1",
}))

vi.mock("../core/app-root", () => ({
	appRoot: () => "/opt/assistant",
}))

describe("runExec", () => {
	beforeEach(() => {
		runCommandMock.mockClear()
	})

	it("passes the assistant runtime environment to shell tools", async () => {
		const { runExec } = await import("./shell")

		await runExec("node -e 'console.log(process.env.ASSISTANT_DATA_DIR)'", {
			cwd: "/tmp",
			timeout: 1234,
		})

		expect(runCommandMock).toHaveBeenCalledWith(
			"node -e 'console.log(process.env.ASSISTANT_DATA_DIR)'",
			expect.objectContaining({
				cwd: "/tmp",
				timeoutMs: 1234,
				env: {
					ASSISTANT_USER_ID: "user-1",
					ASSISTANT_DATA_DIR: ASSISTANT_DIR,
					ASSISTANT_APP_ROOT: "/opt/assistant",
				},
			}),
		)
	})

	it("clamps run_shell timeout seconds before passing milliseconds to exec", async () => {
		const { shellTools } = await import("./shell")
		const runShell = shellTools.find((tool) => tool.name === "run_shell")
		if (!runShell) throw new Error("run_shell tool missing")

		await runShell.execute({ command: "true", timeout: -1 })
		await runShell.execute({ command: "true", timeout: 5000 })

		expect(runCommandMock).toHaveBeenNthCalledWith(1, "true", expect.objectContaining({ timeoutMs: undefined }))
		expect(runCommandMock).toHaveBeenNthCalledWith(2, "true", expect.objectContaining({ timeoutMs: 3600_000 }))
	})

	it("rejects non-string commands before execution", async () => {
		const { shellTools } = await import("./shell")
		const runShell = shellTools.find((tool) => tool.name === "run_shell")
		if (!runShell) throw new Error("run_shell tool missing")

		await expect(runShell.execute({ command: { cmd: "true" } })).rejects.toThrow(/command must be a string/)
		expect(runCommandMock).not.toHaveBeenCalled()
	})
})
