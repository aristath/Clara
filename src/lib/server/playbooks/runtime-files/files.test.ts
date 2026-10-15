import { beforeEach, afterEach, describe, it, expect, vi } from "vitest"
import { mkdtempSync, readFileSync, writeFileSync, rmSync, readdirSync, renameSync, openSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { createAppStore } from "../../core/app-store"
import { closePlaybookFiles, PlaybookFiles, persistPlaybookChange, PendingPlaybookSave } from "./files"
import { queuePath, stepPath, runPath } from "./records"

vi.mock("node:fs", async (original) => {
	const fs = await original<typeof import("node:fs")>()
	return {
		...fs,
		renameSync: vi.fn(fs.renameSync),
		openSync: vi.fn(fs.openSync),
		readFileSync: vi.fn(fs.readFileSync),
	}
})
let root: string
beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "clara-playbook-files-"))
})
afterEach(() => {
	vi.restoreAllMocks()
	closePlaybookFiles()
	rmSync(root, { recursive: true, force: true })
})
const input = (id = "one") => ({
	id,
	scheduleId: "manual",
	playbookId: "test",
	runAsUserId: "user-1",
	inputs: { array: [true, null, 3], text: "raw" },
})
function fixture() {
	const store = createAppStore(root)
	store.withPlaybookTransaction(() => {
		store.createPlaybookRun({ ...input(), mode: "manual", workItemId: "one" })
		store.enqueueWorkItem(input())
	})
	return store
}
function complete(store: ReturnType<typeof createAppStore>, stepId = "loop/0/a/../☃") {
	store.withPlaybookTransaction(() => {
		store.appendPlaybookRunEvent(
			"one",
			"node:complete",
			{ output: '{"asset_id":"retained"}', label: "Step" },
			stepId,
			20,
		)
		store.upsertPlaybookRunStep(
			{ runId: "one", stepId, stepType: "tool", status: "succeeded", resumePolicy: "non_resumable" },
			20,
		)
	})
}
describe("file-backed playbook durability", () => {
	it("reopens atomic admission and retains exact inputs, reasoning, and identities without creating SQLite", () => {
		const store = fixture()
		store.close()
		const reopened = createAppStore(root)
		expect(reopened.getPlaybookRun("one")).toMatchObject({ workItemId: "one", inputs: input().inputs })
		expect(reopened.claimNextWorkItem()).toMatchObject({ id: "one", inputs: input().inputs })
		expect(readdirSync(root)).toEqual(["playbook-runtime"])
	})
	it("preserves tie insertion ordering and active dedupe across restart", () => {
		const store = createAppStore(root)
		for (const id of ["z", "a", "b"]) store.enqueueWorkItem({ ...input(id), dedupeKey: id }, 10)
		store.close()
		const next = createAppStore(root)
		expect(next.enqueueWorkItem({ ...input("duplicate"), dedupeKey: "z" }).id).toBe("z")
		expect(next.claimNextWorkItem(100)?.id).toBe("z")
		expect(next.claimNextWorkItem(100)?.id).toBe("a")
	})
	it("retains run-history insertion ties after reopening", () => {
		const store = createAppStore(root)
		for (const id of ["z", "a", "b"])
			store.createPlaybookRun({ id, playbookId: "test", mode: "manual", runAsUserId: "user-1" }, 10)
		store.close()
		expect(
			createAppStore(root)
				.listPlaybookRuns()
				.map((run) => run.id),
		).toEqual(["z", "a", "b"])
	})
	it("publishes output and succeeded checkpoint together, preserving safe loop IDs", () => {
		const store = fixture()
		complete(store)
		store.close()
		const reopened = createAppStore(root)
		expect(reopened.listPlaybookRunSteps("one")[0]).toMatchObject({
			stepId: "loop/0/a/../☃",
			status: "succeeded",
			resumePolicy: "non_resumable",
		})
		expect(reopened.getPlaybookStepOutput("one", "loop/0/a/../☃")).toContain("retained")
		expect(reopened.getPlaybookRunOutput("one")).toMatchObject({ label: "Step", output: '{"asset_id":"retained"}' })
	})
	it("retries saving an already returned result without repeating its effect", async () => {
		const store = fixture(),
			actual = await vi.importActual<typeof import("node:fs")>("node:fs")
		let fail = true,
			effects = 0
		vi.mocked(renameSync).mockImplementation((from, to) => {
			if (fail && String(to).endsWith("output.json")) {
				fail = false
				throw new Error("disk temporarily unavailable")
			}
			actual.renameSync(from, to)
		})
		effects++
		await persistPlaybookChange(() => complete(store), 1)
		expect(effects).toBe(1)
		expect(store.listPlaybookRunEvents("one")).toHaveLength(1)
		expect(store.getPlaybookRunStep("one", "loop/0/a/../☃")?.status).toBe("succeeded")
	})
	it("replays a partially applied completion journal after process interruption", async () => {
		const store = fixture(),
			actual = await vi.importActual<typeof import("node:fs")>("node:fs")
		vi.mocked(renameSync).mockImplementation((from, to) => {
			if (String(to).endsWith("/meta.json") && String(to).includes("/steps/")) throw new Error("interrupted save")
			actual.renameSync(from, to)
		})
		expect(() => complete(store)).toThrow(PendingPlaybookSave)
		store.close()
		vi.mocked(renameSync).mockImplementation(actual.renameSync)
		const reopened = createAppStore(root)
		expect(reopened.getPlaybookRunStep("one", "loop/0/a/../☃")?.status).toBe("succeeded")
		expect(reopened.getPlaybookStepOutput("one", "loop/0/a/../☃")).toContain("retained")
		expect(readdirSync(join(root, "playbook-runtime", "pending"))).toEqual([])
	})
	it("recovers a damaged current copy and preserves its original bytes", () => {
		const store = fixture()
		store.close()
		const path = join(root, "playbook-runtime", queuePath("one"), "meta.json")
		writeFileSync(path, "damaged bytes")
		expect(createAppStore(root).claimNextWorkItem()?.id).toBe("one")
		const damaged = readdirSync(join(root, "playbook-runtime", queuePath("one"))).find((name) =>
			name.endsWith(".damaged"),
		)!
		expect(readFileSync(join(root, "playbook-runtime", queuePath("one"), damaged), "utf8")).toBe("damaged bytes")
	})
	it("isolates an unreadable queue record, continues known work and blocks ambiguous dedupe admission", () => {
		const store = fixture()
		store.enqueueWorkItem(input("two"))
		store.close()
		const path = join(root, "playbook-runtime", queuePath("one"), "meta.json")
		for (const suffix of ["", ".bak"]) writeFileSync(path + suffix, "broken")
		const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined)
		const reopened = createAppStore(root)
		expect(reopened.claimNextWorkItem()?.id).toBe("two")
		expect(() => reopened.enqueueWorkItem(input("three"))).toThrow("identities are unavailable")
		expect(() => reopened.getWorkItem("one")).toThrow("unavailable")
		warn.mockRestore()
	})
	it("reconciles terminal run and queue without admitting its effects again", () => {
		const store = fixture()
		store.claimNextWorkItem()
		store.markWorkItemRunning("one")
		complete(store)
		store.updatePlaybookRun("one", { status: "succeeded", completedAt: 30 })
		store.close()
		const reopened = createAppStore(root)
		reopened.recoverInterruptedWorkItems()
		reopened.recoverInterruptedPlaybookRuns()
		expect(reopened.getWorkItem("one")?.status).toBe("done")
		expect(reopened.claimNextWorkItem()).toBeNull()
	})
	it("orders and pages event payloads without reading unrelated event bodies", () => {
		const store = fixture()
		for (const now of [30, 10, 20])
			store.appendPlaybookRunEvent("one", "event", { large: "x".repeat(10000) }, null, now)
		vi.mocked(readFileSync).mockClear()
		vi.mocked(openSync).mockClear()
		const page = store.listPlaybookRunEvents("one", 1)
		expect(page[0].createdAt).toBe(10)
		expect(vi.mocked(openSync).mock.calls.filter(([path]) => String(path).includes("/events/"))).toHaveLength(2)
		expect(store.listPlaybookRunEvents("one", 10, page[0].id).map((event) => event.createdAt)).toEqual([20, 30])
	})
	it("polls an indexed active queue without opening completed history or inputs", () => {
		const store = createAppStore(root)
		for (let i = 0; i < 150; i++) {
			store.enqueueWorkItem(input(String(i)), i)
			store.finishWorkItem(String(i), "done", null, i)
		}
		store.listRunningWorkItems()
		vi.mocked(readFileSync).mockClear()
		vi.mocked(openSync).mockClear()
		expect(store.claimNextWorkItem()).toBeNull()
		expect(store.listRunningWorkItems()).toEqual([])
		expect(vi.mocked(readFileSync)).not.toHaveBeenCalled()
	})
	it("reads resume output directly without scanning events", () => {
		const store = fixture()
		complete(store)
		vi.mocked(readFileSync).mockClear()
		vi.mocked(openSync).mockClear()
		expect(store.getPlaybookStepOutput("one", "loop/0/a/../☃")).toContain("retained")
		expect(vi.mocked(openSync).mock.calls.some(([path]) => String(path).includes("/events/"))).toBe(false)
	})
	it("refuses existing SQLite without migration and does not modify it, while pairing remains independent", () => {
		const bytes = "retained original SQLite",
			path = join(root, "app.sqlite")
		writeFileSync(path, bytes)
		const store = createAppStore(root)
		expect(() => store.listWorkItems()).toThrow("migration is required")
		expect(readFileSync(path, "utf8")).toBe(bytes)
		expect(() => store.listDevices()).not.toThrow()
	})
	it("refuses an incomplete inventory instead of inventing an empty queue", () => {
		const store = fixture()
		store.close()
		rmSync(join(root, "playbook-runtime", "queue"), { recursive: true })
		expect(() => createAppStore(root).listWorkItems()).toThrow("inventory is missing")
	})
	it("retries a damaged run's recovery while other queue work proceeds", async () => {
		const store = fixture()
		store.enqueueWorkItem(input("two"))
		store.claimNextWorkItem()
		store.markWorkItemRunning("one")
		store.updatePlaybookRun("one", { status: "running", startedAt: 1 })
		store.upsertPlaybookRunStep({
			runId: "one",
			stepId: "save",
			stepType: "tool",
			status: "running",
			resumePolicy: "non_resumable",
		})
		store.close()
		const path = join(root, "playbook-runtime", stepPath("one", "save"), "meta.json"),
			original = readFileSync(path)
		for (const suffix of ["", ".bak"]) writeFileSync(path + suffix, "broken")
		vi.spyOn(console, "warn").mockImplementation(() => undefined)
		vi.useFakeTimers()
		const reopened = createAppStore(root)
		reopened.recoverInterruptedWorkItems()
		reopened.recoverInterruptedPlaybookRuns()
		expect(reopened.claimNextWorkItem()?.id).toBe("two")
		for (const suffix of ["", ".bak"]) writeFileSync(path + suffix, original)
		await vi.advanceTimersByTimeAsync(3100)
		expect(reopened.getPlaybookRunStep("one", "save")).toMatchObject({
			status: "interrupted",
			resumePolicy: "non_resumable",
		})
		expect(reopened.claimNextWorkItem()?.id).toBe("one")
		vi.useRealTimers()
	})
	it("recovers interrupted first initialization without an existing SQLite source", async () => {
		const actual = await vi.importActual<typeof import("node:fs")>("node:fs")
		let fail = true
		vi.mocked(renameSync).mockImplementation((from, to) => {
			if (fail && String(to).endsWith("state.json")) {
				fail = false
				throw new Error("initialization interrupted")
			}
			actual.renameSync(from, to)
		})
		const store = createAppStore(root)
		expect(() => store.listWorkItems()).toThrow("initialization unavailable")
		store.close()
		expect(createAppStore(root).listWorkItems()).toEqual([])
	})
	it("does not overwrite an existing run whose metadata copies are missing", () => {
		const store = fixture()
		store.close()
		const path = join(root, "playbook-runtime", runPath("one"), "meta.json")
		for (const suffix of ["", ".bak"]) rmSync(path + suffix)
		const reopened = createAppStore(root)
		expect(() => reopened.getPlaybookRun("one")).toThrow("metadata is missing")
		expect(() => reopened.createPlaybookRun({ ...input(), mode: "manual" })).toThrow("metadata is missing")
	})
	it("enforces one writer even when a second module process attempts admission", () => {
		fixture()
		const competing = new PlaybookFiles(join(root, "playbook-runtime"))
		expect(() => competing.ensure()).toThrow("already has a writer")
	})
})
