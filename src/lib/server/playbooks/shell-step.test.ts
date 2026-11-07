import { afterEach, expect, it, vi } from "vitest"
import { existsSync, mkdtempSync, rmSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { runPreparedShellStep } from "./shell-step"
import * as registry from "../tools/native-registry"
import { GoTransportError } from "../core/go-engine"

const workspace = vi.hoisted(() => ({ wait: undefined as Promise<void> | undefined }))
vi.mock("./durable-run-state", async (importOriginal) => {
	const actual = await importOriginal<typeof import("./durable-run-state")>()
	return {
		...actual,
		ensurePlaybookWorkspace: async (cwd: string) => {
			await workspace.wait
			await actual.ensurePlaybookWorkspace(cwd)
		},
	}
})
afterEach(() => {
	workspace.wait = undefined
})
it("checks authorization after a workspace wait before starting an actual shell effect", async () => {
	const cwd = mkdtempSync(join(tmpdir(), "clara-shell-authorize-"))
	let ready!: () => void
	workspace.wait = new Promise((resolve) => {
		ready = resolve
	})
	let permitted = true
	const authorize = vi.fn(() => {
		expect(existsSync(join(cwd, ".work"))).toBe(true)
		if (!permitted) throw new Error("Shell permission revoked")
	})
	try {
		const execution = runPreparedShellStep(
			{ command: "touch effect", cwd, timeout: 0, playbookCwd: cwd },
			undefined,
			authorize,
		)
		await Promise.resolve()
		expect(authorize).not.toHaveBeenCalled()
		permitted = false
		ready()
		await expect(execution).rejects.toThrow("Shell permission revoked")
		expect(authorize).toHaveBeenCalledOnce()
		expect(existsSync(join(cwd, "effect"))).toBe(false)
	} finally {
		ready()
		rmSync(cwd, { recursive: true, force: true })
	}
})

it("repairs native output formatting without repeating an accepted playbook shell command", async () => {
	const cwd = mkdtempSync(join(tmpdir(), "clara-shell-format-recovery-"))
	const format = vi.spyOn(registry, "toolRegistry").mockImplementationOnce(() => {
		throw new GoTransportError("Core replaced after the process completed")
	})
	try {
		const result = await runPreparedShellStep({
			command: "printf x >> effect; printf 'Accepted output'",
			cwd,
			timeout: 0,
			playbookCwd: cwd,
		})
		expect(result).toEqual({ output: "Accepted output", exitCode: 0 })
		expect(format).toHaveBeenCalledTimes(2)
		expect(readFileSync(join(cwd, "effect"), "utf8")).toBe("x")
	} finally {
		format.mockRestore()
		rmSync(cwd, { recursive: true, force: true })
	}
})
