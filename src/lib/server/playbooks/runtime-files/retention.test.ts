import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
	existsSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
	renameSync,
	symlinkSync,
} from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { createAppStore } from "../../core/app-store"
import { closePlaybookFiles, playbookFiles, PendingPlaybookSave } from "./files"
import { prunePlaybookHistory, PLAYBOOK_RETENTION_MS } from "./retention"
import { queuePath, runPath } from "./records"

vi.mock("node:fs", async (original) => {
	const fs = await original<typeof import("node:fs")>()
	return { ...fs, renameSync: vi.fn(fs.renameSync), rmSync: vi.fn(fs.rmSync) }
})

let root: string
const now = 10 * PLAYBOOK_RETENTION_MS
const old = now - PLAYBOOK_RETENTION_MS - 1
const recent = now - PLAYBOOK_RETENTION_MS + 1
const request = (id: string) => ({ id, playbookId: "test", scheduleId: "manual", runAsUserId: "user-1" })
beforeEach(async () => {
	const fs = await vi.importActual<typeof import("node:fs")>("node:fs")
	vi.mocked(renameSync).mockImplementation(fs.renameSync)
	vi.mocked(rmSync).mockImplementation(fs.rmSync)
	root = mkdtempSync(join(tmpdir(), "clara-playbook-retention-"))
})
afterEach(() => {
	vi.restoreAllMocks()
	closePlaybookFiles()
	rmSync(root, { recursive: true, force: true })
})
const runtime = () => join(root, "playbook-runtime")
const prune = (protectedIds = new Set<string>()) => prunePlaybookHistory(playbookFiles(runtime()), protectedIds, now)
function completed(id: string, time = old, status: "succeeded" | "failed" | "cancelled" | "interrupted" = "succeeded") {
	const app = createAppStore(root)
	app.enqueueWorkItem(request(id), time - 2)
	app.createPlaybookRun({ ...request(id), workItemId: id, mode: "manual" }, time - 2)
	app.appendPlaybookRunEvent(id, "node:complete", { output: "saved output" }, "step", time - 1)
	app.upsertPlaybookRunStep({ runId: id, stepId: "step", stepType: "tool", status: "succeeded" }, time - 1)
	app.updatePlaybookRun(id, { status, completedAt: time }, time)
	// Linked queue completion normally follows execution admission.
	app.finishWorkItem(id, status === "succeeded" ? "done" : status === "cancelled" ? "cancelled" : "error", null, time)
	return app
}

describe("one-day playbook retention", () => {
	it("removes all expired terminal records, steps, outputs and backup copies, preserving recent history and allocation state", () => {
		const app = completed("success")
		for (const status of ["failed", "cancelled", "interrupted"] as const) completed(status, old, status)
		completed("recent", recent)
		const state = readFileSync(join(runtime(), "state.json"), "utf8")
		const before = readdirSync(join(runtime(), "pending"))
		expect(prune()).toBe(8)
		for (const id of ["success", "failed", "cancelled", "interrupted"]) {
			expect(app.getPlaybookRun(id)).toBeNull()
			expect(app.getWorkItem(id)).toBeNull()
			expect(existsSync(join(runtime(), runPath(id)))).toBe(false)
			expect(existsSync(join(runtime(), queuePath(id)))).toBe(false)
		}
		expect(app.listPlaybookRuns().map((r) => r.id)).toEqual(["recent"])
		expect(app.listWorkItems().map((r) => r.id)).toEqual(["recent"])
		expect(readdirSync(join(runtime(), "expired"))).toEqual([])
		expect(readdirSync(join(runtime(), "pending"))).toEqual(before)
		expect(readFileSync(join(runtime(), "state.json"), "utf8")).toBe(state)
		app.close()
		const reopened = createAppStore(root)
		expect(reopened.getPlaybookRun("success")).toBeNull()
		expect(reopened.getPlaybookRunOutput("recent")?.output).toBe("saved output")
		expect(prune()).toBe(0)
	})
	it("uses completion time and preserves active queues, waiting runs and recently updated results", () => {
		const app = completed("late", recent)
		app.enqueueWorkItem(request("queued"), old)
		app.createPlaybookRun({ ...request("waiting"), mode: "manual", status: "waiting" }, old)
		completed("updated")
		app.updatePlaybookRun("updated", { title: "readjusted" }, recent)
		expect(prune()).toBe(0)
		expect(app.getPlaybookRun("waiting")?.status).toBe("waiting")
		expect(app.getWorkItem("queued")?.status).toBe("queued")
	})
	it("keeps nested results until their complete parent/child execution has expired", () => {
		const app = completed("child")
		app.createPlaybookRun({ ...request("parent"), mode: "manual", status: "waiting" }, old)
		app.appendPlaybookRunEvent("parent", "child_run", { runId: "child" }, null, old)
		expect(prune()).toBe(0)
		expect(app.getPlaybookRunOutput("child")?.output).toBe("saved output")
		app.updatePlaybookRun("parent", { status: "succeeded", completedAt: recent }, recent)
		expect(prune()).toBe(0)
		expect(prunePlaybookHistory(playbookFiles(runtime()), new Set(), now + PLAYBOOK_RETENTION_MS)).toBe(3)
	})
	it("preserves linked queue/run pairs and runs still needed by pending tool jobs", () => {
		const app = completed("linked")
		app.updatePlaybookRun("linked", { status: "waiting" }, old)
		completed("tool-owned")
		expect(prune(new Set(["tool-owned"]))).toBe(0)
		expect(app.getWorkItem("linked")).not.toBeNull()
		expect(app.getPlaybookRun("tool-owned")).not.toBeNull()
		expect(prune()).toBe(2)
	})
	it("defers deletion while an execution save is pending", () => {
		const app = completed("done")
		const rename = vi.mocked(renameSync).getMockImplementation()!
		vi.mocked(renameSync).mockImplementation((source, target) => {
			if (String(target).includes("/runs/")) throw new Error("disk temporarily unavailable")
			return rename(source, target)
		})
		expect(() => app.updatePlaybookRun("done", { title: "new" }, old)).toThrow(PendingPlaybookSave)
		expect(() => prune()).toThrow()
		expect(existsSync(join(runtime(), runPath("done")))).toBe(true)
	})
	it("preserves all records if a run identity is unreadable", () => {
		completed("done").close()
		vi.spyOn(console, "warn").mockImplementation(() => undefined)
		writeFileSync(join(runtime(), runPath("done"), "meta.json"), "broken")
		writeFileSync(join(runtime(), runPath("done"), "meta.json.bak"), "broken")
		closePlaybookFiles()
		expect(() => prune()).toThrow()
		expect(existsSync(join(runtime(), queuePath("done")))).toBe(true)
	})
	it("expires at the 24-hour boundary and handles older records without a completion timestamp", () => {
		const app = completed("boundary", now - PLAYBOOK_RETENTION_MS)
		completed("legacy")
		app.updatePlaybookRun("legacy", { completedAt: null }, old)
		completed("young", recent)
		expect(prune()).toBe(4)
		expect(app.getPlaybookRun("boundary")).toBeNull()
		expect(app.getPlaybookRun("legacy")).toBeNull()
		expect(app.getPlaybookRun("young")).not.toBeNull()
	})
	it("recovers a crash during physical deletion without leaving half-deleted live records", () => {
		const app = completed("done")
		const original = vi.mocked(rmSync).getMockImplementation()!
		vi.mocked(rmSync).mockImplementation((path, options) => {
			if (String(path).includes("/expired/")) throw new Error("interrupted removal")
			return original(path, options)
		})
		expect(() => prune()).toThrow("interrupted removal")
		app.close()
		vi.mocked(rmSync).mockImplementation(original)
		const reopened = createAppStore(root)
		expect(() => reopened.listPlaybookRuns()).not.toThrow()
		prune()
		expect(reopened.getPlaybookRun("done")).toBeNull()
		expect(reopened.getWorkItem("done")).toBeNull()
		expect(readdirSync(join(runtime(), "expired"))).toEqual([])
	})
	it("rejects a symlink substituted for the expiration directory", () => {
		completed("done")
		const outside = mkdtempSync(join(tmpdir(), "clara-retention-outside-"))
		try {
			writeFileSync(join(outside, "keep"), "keep")
			symlinkSync(outside, join(runtime(), "expired"))
			expect(() => prune()).toThrow()
			expect(existsSync(join(outside, "keep"))).toBe(true)
			expect(existsSync(join(runtime(), runPath("done")))).toBe(true)
		} finally {
			rmSync(outside, { recursive: true, force: true })
		}
	})
})
