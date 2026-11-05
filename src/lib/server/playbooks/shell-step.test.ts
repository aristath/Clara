import { afterEach, expect, it, vi } from "vitest"
import { existsSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { runPreparedShellStep } from "./shell-step"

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
