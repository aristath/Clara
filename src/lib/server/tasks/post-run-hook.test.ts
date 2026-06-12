import { mkdtempSync, rmSync } from "node:fs"
import { mkdir, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const getTaskMock = vi.hoisted(() => vi.fn())
const enqueueTaskRunMock = vi.hoisted(() => vi.fn())

vi.mock("./definitions", () => ({ getTask: getTaskMock }))
vi.mock("../scheduling/queue", () => ({ enqueueTaskRun: enqueueTaskRunMock }))

import { fireHook } from "./post-run-hook"

const tempDirs: string[] = []

beforeEach(() => {
	getTaskMock.mockReset()
	enqueueTaskRunMock.mockReset()
	enqueueTaskRunMock.mockResolvedValue({ id: "queued-hook", status: "queued" })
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
	it("queues the hook task once per completed step log with step inputs", async () => {
		getTaskMock.mockReturnValue({ id: "h", name: "H", schedule: null, enabled: true, steps: [] })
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

		expect(getTaskMock).toHaveBeenCalledWith("h")
		expect(enqueueTaskRunMock).toHaveBeenNthCalledWith(1, {
			task: "h",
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
		expect(enqueueTaskRunMock).toHaveBeenNthCalledWith(2, {
			task: "h",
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
		getTaskMock.mockReturnValue({ id: "h", name: "H", schedule: null, enabled: true, steps: [] })
		enqueueTaskRunMock.mockRejectedValue(new Error("boom"))
		const logRoot = mkdtempSync(join(tmpdir(), "assistant-run-logs-"))
		tempDirs.push(logRoot)
		await writeStepLog(logRoot, "p", "fetch", "step:  fetch\nlabel: Fetch\n")

		await expect(fireHook("h", "p", { logRoot })).resolves.toBeUndefined()
	})

	it("returns silently when the hook task is missing", async () => {
		getTaskMock.mockReturnValue(null)

		await fireHook("missing", "p")

		expect(enqueueTaskRunMock).not.toHaveBeenCalled()
	})

	it("returns silently when the parent run has no step logs", async () => {
		getTaskMock.mockReturnValue({ id: "h", name: "H", schedule: null, enabled: true, steps: [] })
		const logRoot = mkdtempSync(join(tmpdir(), "assistant-run-logs-"))
		tempDirs.push(logRoot)

		await fireHook("h", "parent-run-id", { logRoot })

		expect(enqueueTaskRunMock).not.toHaveBeenCalled()
	})

	it("logs non-missing log discovery errors instead of treating them as empty logs", async () => {
		getTaskMock.mockReturnValue({ id: "h", name: "H", schedule: null, enabled: true, steps: [] })
		const logRoot = mkdtempSync(join(tmpdir(), "assistant-run-logs-"))
		tempDirs.push(logRoot)
		await writeFile(join(logRoot, "parent-run-id"), "not a directory", "utf8")
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined)

		try {
			await fireHook("h", "parent-run-id", { logRoot })
			expect(enqueueTaskRunMock).not.toHaveBeenCalled()
			expect(errorSpy).toHaveBeenCalledWith(
				"Post-run hook failed:",
				expect.stringMatching(/ENOTDIR|not a directory/i),
			)
		} finally {
			errorSpy.mockRestore()
		}
	})
})
