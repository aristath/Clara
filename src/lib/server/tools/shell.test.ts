import { beforeEach, describe, expect, it, vi } from "vitest"
import { CLARA_DIR } from "../core/paths"
import { callTestTool } from "./native-tool-test-support"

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

vi.mock("../core/users", async (original) => ({
	...(await original<typeof import("../core/users")>()),
	currentUserId: () => "user-1",
}))

vi.mock("../core/app-root", () => ({
	appRoot: appRootMock,
}))

describe("native run_shell", () => {
	beforeEach(() => {
		runCommandMock.mockClear()
	})

	it("passes the Clara runtime environment to shell tools", async () => {
		await callTestTool("run_shell", {
			command: "node -e 'console.log(process.env.CLARA_DATA_DIR)'",
			cwd: "/tmp",
			timeout: 1,
		})

		expect(runCommandMock).toHaveBeenCalledWith(
			"node -e 'console.log(process.env.CLARA_DATA_DIR)'",
			expect.objectContaining({
				cwd: "/tmp",
				timeoutMs: 1000,
				env: {
					CLARA_USER_ID: "user-1",
					CLARA_DATA_DIR: CLARA_DIR,
					CLARA_APP_ROOT: appRootMock(),
				},
			}),
		)
	})

	it("clamps run_shell timeout seconds before passing milliseconds to exec", async () => {
		await callTestTool("run_shell", { command: "true", timeout: -1 })
		await callTestTool("run_shell", { command: "true", timeout: 5000 })

		expect(runCommandMock).toHaveBeenNthCalledWith(1, "true", expect.objectContaining({ timeoutMs: undefined }))
		expect(runCommandMock).toHaveBeenNthCalledWith(2, "true", expect.objectContaining({ timeoutMs: 3600_000 }))
	})

	it("rejects non-string commands before execution", async () => {
		await expect(callTestTool("run_shell", { command: { cmd: "true" } })).rejects.toThrow()
		expect(runCommandMock).not.toHaveBeenCalled()
	})

	it("accepts numeric timeout strings and rejects partial numbers before execution", async () => {
		await callTestTool("run_shell", { command: "true", timeout: "30" })
		expect(runCommandMock).toHaveBeenCalledWith("true", expect.objectContaining({ timeoutMs: 30_000 }))
		runCommandMock.mockClear()
		await expect(callTestTool("run_shell", { command: "true", timeout: "30seconds" })).rejects.toThrow()
		expect(runCommandMock).not.toHaveBeenCalled()
	})
})
