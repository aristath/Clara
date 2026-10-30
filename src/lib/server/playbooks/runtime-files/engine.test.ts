import { afterEach, expect, it, vi } from "vitest"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createAppStore } from "../../core/app-store"
import { closePlaybookFiles, persistPlaybookChange } from "./files"

const fault = vi.hoisted(() => ({ phase: "", attempts: 0 }))
vi.mock("./engine", async (importOriginal) => {
	const actual = await importOriginal<typeof import("./engine")>()
	return {
		...actual,
		playbookQuery: (request: Record<string, unknown>) => {
			if (request.op !== "commit" || !fault.phase) return actual.playbookQuery(request)
			fault.attempts++
			const phase = fault.phase
			fault.phase = ""
			if (phase === "after") {
				actual.playbookQuery(request)
				throw new Error("connection closed after publication")
			}
			return { error: { kind: "pending", message: "temporary write failure" } }
		},
	}
})
let root: string | undefined
afterEach(() => {
	fault.phase = ""
	fault.attempts = 0
	closePlaybookFiles()
	if (root) rmSync(root, { recursive: true, force: true })
})
it.each(["before", "after"] as const)(
	"retries %s publication without rerunning the callback or duplicating its event",
	async (phase) => {
		root = mkdtempSync(join(tmpdir(), "clara-playbook-bridge-"))
		const app = createAppStore(root)
		app.createPlaybookRun({ id: "run", playbookId: "test", mode: "manual", runAsUserId: "user-1" }, 1)
		fault.phase = phase
		let callbacks = 0
		const result = await persistPlaybookChange(
			() =>
				app.withPlaybookTransaction(() => {
					callbacks++
					app.appendPlaybookRunEvent("run", "node:complete", { output: "retained result" }, "step", 2)
					app.upsertPlaybookRunStep(
						{
							runId: "run",
							stepId: "step",
							stepType: "tool",
							status: "succeeded",
							resumePolicy: "non_resumable",
						},
						2,
					)
					return { saved: true }
				}),
			1,
		)
		expect(result).toEqual({ saved: true })
		expect(callbacks).toBe(1)
		expect(fault.attempts).toBe(1)
		app.close()
		const reopened = createAppStore(root)
		expect(reopened.listPlaybookRunEvents("run")).toHaveLength(1)
		expect(reopened.getPlaybookStepOutput("run", "step")).toBe("retained result")
		expect(reopened.getPlaybookRunStep("run", "step")?.status).toBe("succeeded")
	},
)
