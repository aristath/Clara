import { mkdtempSync, rmSync } from "node:fs"
import { mkdir, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const getPlaybookMock = vi.hoisted(() => vi.fn())
const enqueuePlaybookRunMock = vi.hoisted(() => vi.fn())

vi.mock("./definitions", () => ({ getPlaybook: getPlaybookMock }))
vi.mock("./queue", () => ({ enqueuePlaybookRun: enqueuePlaybookRunMock }))

import { fireHook } from "./post-run-hook"

const tempDirs: string[] = []

beforeEach(() => {
	getPlaybookMock.mockReset()
	enqueuePlaybookRunMock.mockReset()
	enqueuePlaybookRunMock.mockResolvedValue({ id: "queued-hook", status: "queued" })
})

afterEach(() => {
	for (const dir of tempDirs.splice(0)) {
		rmSync(dir, { recursive: true, force: true })
	}
})

async function writeStepLog(root: string, runId: string, stepPath: string, content: string) {
	const dir = join(root, runId, ...stepPath.split("/"))
	await mkdir(dir, { recursive: true })
	await writeFile(join(dir, "001.log"), content, "utf8")
}

describe("fireHook", () => {
	it("queues the hook playbook once per completed step log with step inputs", async () => {
		getPlaybookMock.mockReturnValue({ id: "h", name: "H", schedule: null, enabled: true, steps: [] })
		const logRoot = mkdtempSync(join(tmpdir(), "assistant-run-logs-"))
		tempDirs.push(logRoot)
		await writeStepLog(
			logRoot,
			"parent-run-id",
			"fetch",
			[
				"================================================================================",
				"2026-05-07T10:00:00.000Z | step_start",
				"step:  fetch",
				"label: Fetch Articles",
				"================================================================================",
			].join("\n"),
		)
		await writeStepLog(
			logRoot,
			"parent-run-id",
			"loop[0]/summarize",
			[
				"================================================================================",
				"2026-05-07T10:01:00.000Z | step_start",
				"step:  summarize",
				"label: Summarize Article",
				"loop:  loop[0]",
				"================================================================================",
			].join("\n"),
		)

		await fireHook("h", "parent-run-id", { logRoot })

		expect(getPlaybookMock).toHaveBeenCalledWith("h")
		expect(enqueuePlaybookRunMock).toHaveBeenNthCalledWith(1, {
			playbook: "h",
			title: "Post-run hook: H / fetch",
			inputs: {
				run_id: "parent-run-id",
				step_id: "fetch",
				step_label: "Fetch Articles",
				step_path: "fetch",
				step_log_path: join(logRoot, "parent-run-id", "fetch"),
			},
			dedupeKey: "post-run-hook:h:parent-run-id:fetch",
		})
		expect(enqueuePlaybookRunMock).toHaveBeenNthCalledWith(2, {
			playbook: "h",
			title: "Post-run hook: H / loop[0]/summarize",
			inputs: {
				run_id: "parent-run-id",
				step_id: "summarize",
				step_label: "Summarize Article",
				step_path: "loop[0]/summarize",
				step_log_path: join(logRoot, "parent-run-id", "loop[0]", "summarize"),
			},
			dedupeKey: "post-run-hook:h:parent-run-id:loop[0]/summarize",
		})
	})

	it("does not throw when hook enqueue fails", async () => {
		getPlaybookMock.mockReturnValue({ id: "h", name: "H", schedule: null, enabled: true, steps: [] })
		enqueuePlaybookRunMock.mockRejectedValue(new Error("boom"))
		const logRoot = mkdtempSync(join(tmpdir(), "assistant-run-logs-"))
		tempDirs.push(logRoot)
		await writeStepLog(logRoot, "p", "fetch", "step:  fetch\nlabel: Fetch\n")

		await expect(fireHook("h", "p", { logRoot })).resolves.toBeUndefined()
	})

	it("returns silently when the hook playbook is missing", async () => {
		getPlaybookMock.mockReturnValue(null)

		await fireHook("missing", "p")

		expect(enqueuePlaybookRunMock).not.toHaveBeenCalled()
	})

	it("returns silently when the parent run has no step logs", async () => {
		getPlaybookMock.mockReturnValue({ id: "h", name: "H", schedule: null, enabled: true, steps: [] })
		const logRoot = mkdtempSync(join(tmpdir(), "assistant-run-logs-"))
		tempDirs.push(logRoot)

		await fireHook("h", "parent-run-id", { logRoot })

		expect(enqueuePlaybookRunMock).not.toHaveBeenCalled()
	})

	it("logs non-missing log discovery errors instead of treating them as empty logs", async () => {
		getPlaybookMock.mockReturnValue({ id: "h", name: "H", schedule: null, enabled: true, steps: [] })
		const logRoot = mkdtempSync(join(tmpdir(), "assistant-run-logs-"))
		tempDirs.push(logRoot)
		await writeFile(join(logRoot, "parent-run-id"), "not a directory", "utf8")
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined)

		try {
			await fireHook("h", "parent-run-id", { logRoot })
			expect(enqueuePlaybookRunMock).not.toHaveBeenCalled()
			expect(errorSpy).toHaveBeenCalledWith(
				"Post-run hook failed:",
				expect.stringMatching(/ENOTDIR|not a directory/i),
			)
		} finally {
			errorSpy.mockRestore()
		}
	})
})
