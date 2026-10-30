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
	const query = store.files.query.bind(store.files)
	let failed = false
	vi.spyOn(store.files, "query").mockImplementation((op, args) => {
		if (!failed && op === "effectReturn" && args?.value === 42) {
			failed = true
			throw new AutomationStorageError("temporary disk failure")
		}
		return query(op, args)
	})
	const action = vi.fn(() => 42),
		pending = automationEffect(store, "run", "core-action", action)
	await vi.advanceTimersByTimeAsync(3100)
	expect(failed).toBe(true)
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
