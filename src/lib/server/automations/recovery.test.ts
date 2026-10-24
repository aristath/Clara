import { mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { createAutomationStore, type AutomationStore } from "./store"
import { AutomationStorageError, closeAutomationFiles } from "./files"
import { automationEffect } from "./effects"
let root: string, store: AutomationStore
beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "clara-automation-recovery-"))
	store = createAutomationStore(root)
})
afterEach(() => {
	vi.restoreAllMocks()
	vi.useRealTimers()

	closeAutomationFiles()
	rmSync(root, { recursive: true, force: true })
})
it("retains returned effects during save retries and reuses them after restart", async () => {
	vi.useFakeTimers()
	const put = store.files.put.bind(store.files)
	vi.spyOn(store.files, "put").mockImplementation((kind, id, value, separate) => {
		if (value.state === "returned" && value.value === 42) {
			store.files.put = put
			throw new AutomationStorageError("temporary disk failure")
		}
		return put(kind, id, value, separate)
	})
	const action = vi.fn(() => 42),
		pending = automationEffect(store, "run", "core-action", action)
	await vi.advanceTimersByTimeAsync(3100)
	expect(await pending).toBe(42)
	expect(action).toHaveBeenCalledOnce()
	closeAutomationFiles(root)
	const reopened = createAutomationStore(root)
	expect(await automationEffect(reopened, "run", "core-action", action)).toBe(42)
	expect(action).toHaveBeenCalledOnce()
})
it("never reissues a model request whose result was lost in a crash", async () => {
	const id = JSON.stringify(["run", "clara-answer"])
	store.files.put(
		"effects",
		id,
		{ id, runId: "run", kind: "clara-answer", state: "running", value: null, startedAt: 1000 },
		["value"],
	)
	const action = vi.fn(() => "must not run")
	await expect(automationEffect(store, "run", "clara-answer", action)).rejects.toThrow("outcome_uncertain")
	expect(action).not.toHaveBeenCalled()
})
