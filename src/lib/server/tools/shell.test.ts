import { beforeEach, describe, expect, it, vi } from "vitest"
import { CLARA_DIR } from "../core/paths"

const runCommandMock = vi.hoisted(() =>
	vi.fn(() =>
		Promise.resolve({
			stdout: "ok\n",
			stderr: "",
			exitCode: 0,
			timedOut: false,
			signal: null,
		}),
	),
)

const appRootMock = vi.hoisted(() => vi.fn(() => process.cwd()))

vi.mock("../integrations/shell-exec", () => ({
	runCommand: runCommandMock,
}))

vi.mock("../core/users", () => ({
	currentUserId: () => "user-1",
}))

vi.mock("../core/app-root", () => ({
	appRoot: appRootMock,
}))

describe("runExec", () => {
	beforeEach(() => {
		runCommandMock.mockClear()
	})

	it("passes the Clara runtime environment to shell tools", async () => {
		const { runExec } = await import("./shell")

		await runExec("node -e 'console.log(process.env.CLARA_DATA_DIR)'", {
			cwd: "/tmp",
			timeout: 1234,
		})

		expect(runCommandMock).toHaveBeenCalledWith(
			"node -e 'console.log(process.env.CLARA_DATA_DIR)'",
			expect.objectContaining({
				cwd: "/tmp",
				timeoutMs: 1234,
				env: {
					CLARA_USER_ID: "user-1",
					CLARA_DATA_DIR: CLARA_DIR,
					CLARA_APP_ROOT: appRootMock(),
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

		await expect(runShell.execute({ command: { cmd: "true" } })).rejects.toThrow()
		expect(runCommandMock).not.toHaveBeenCalled()
	})

	it("accepts numeric timeout strings and rejects partial numbers before execution", async () => {
		const { shellTools } = await import("./shell")
		const runShell = shellTools.find((tool) => tool.name === "run_shell")!
		await runShell.execute({ command: "true", timeout: "30" })
		expect(runCommandMock).toHaveBeenCalledWith("true", expect.objectContaining({ timeoutMs: 30_000 }))
		runCommandMock.mockClear()
		await expect(runShell.execute({ command: "true", timeout: "30seconds" })).rejects.toThrow()
		expect(runCommandMock).not.toHaveBeenCalled()
	})
})
