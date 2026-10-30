import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { PlaybookFiles, PendingPlaybookSave } from "./files"
import { PlaybookStorageError, stepPath } from "./records"
import { buildPlaybookFileStore } from "./store"

let root: string
let files: PlaybookFiles
let store: ReturnType<typeof buildPlaybookFileStore>
beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "clara-playbook-parity-"))
	files = new PlaybookFiles(root)
	store = buildPlaybookFileStore(files)
})
afterEach(() => {
	files.close()
	rmSync(root, { recursive: true, force: true })
})
const input = (id: string) => ({ id, scheduleId: "schedule", playbookId: "test", runAsUserId: "user-1" })
async function restartWorker() {
	const { pid } = JSON.parse(readFileSync(join(root, "writer.json"), "utf8")) as { pid: number }
	expect(pid).not.toBe(process.pid)
	process.kill(pid, "SIGKILL")
	await vi.waitFor(() => expect(() => files.ensure()).not.toThrow(), { timeout: 5000, interval: 25 })
}
function failedSave(change: () => unknown): PendingPlaybookSave {
	let failure: unknown
	try {
		files.atomic(() => {
			const result = change()
			renameSync(join(root, "pending"), join(root, "pending.saved"))
			writeFileSync(join(root, "pending"), "journal temporarily unavailable")
			return result
		})
	} catch (error) {
		failure = error
	} finally {
		rmSync(join(root, "pending"))
		renameSync(join(root, "pending.saved"), join(root, "pending"))
	}
	expect(failure).toBeInstanceOf(PendingPlaybookSave)
	return failure as PendingPlaybookSave
}
it("restores unpublished admission guards before handling another request after worker death", async () => {
	const enqueue = (id: string) => store.enqueueWorkItem({ ...input(id), dedupeKey: "same request" }, 10)
	const pending = failedSave(() => enqueue("a"))
	await restartWorker()
	try {
		expect(enqueue("b").id).toBe("a")
	} catch (error) {
		expect(error).toBeInstanceOf(PlaybookStorageError)
	}
	pending.retry()
	expect(store.listWorkItems().map((item) => [item.id, item.dedupeKey])).toEqual([["a", "same request"]])
})
it("restores deferred run recovery before claiming work, then resumes it after repair", async () => {
	for (const [id, at] of [
		["bad", 10],
		["good", 20],
	] as const)
		store.enqueueWorkItem(input(id), at)
	store.createPlaybookRun({ ...input("bad"), mode: "queued", workItemId: "bad", status: "running" }, 10)
	store.claimNextWorkItem(30)
	store.markWorkItemRunning("bad", 30)
	store.upsertPlaybookRunStep(
		{ runId: "bad", stepId: "save", stepType: "tool", status: "running", resumePolicy: "non_resumable" },
		30,
	)
	files.close()
	files = new PlaybookFiles(root)
	store = buildPlaybookFileStore(files)
	const path = join(root, stepPath("bad", "save"), "meta.json")
	const original = readFileSync(path)
	writeFileSync(path, "damaged checkpoint")
	store.recoverInterruptedWorkItems(40)
	store.recoverInterruptedPlaybookRuns(40)
	await restartWorker()
	expect(store.claimNextWorkItem(50)?.id).toBe("good")
	writeFileSync(path, original)
	await vi.waitFor(
		() =>
			expect(store.getPlaybookRunStep("bad", "save")).toMatchObject({
				status: "interrupted",
				resumePolicy: "non_resumable",
			}),
		{ timeout: 5000 },
	)
	expect(store.claimNextWorkItem(50)?.id).toBe("bad")
})
it("clears explicit undefined fields while preserving omitted fields and retained artifacts", () => {
	store.createPlaybookRun({ ...input("run"), mode: "manual", title: "saved title", reasoningEffort: "high" }, 1)
	store.updatePlaybookRun(
		"run",
		{ error: "retained", currentStepId: "save", outputArtifacts: [{ id: "artifact" }] },
		2,
	)
	expect(store.updatePlaybookRun("run", {}, 3)).toMatchObject({ title: "saved title", reasoningEffort: "high" })
	expect(
		store.updatePlaybookRun(
			"run",
			{
				title: undefined,
				reasoningEffort: undefined,
				error: undefined,
				currentStepId: undefined,
				outputArtifacts: undefined,
			},
			4,
		),
	).toMatchObject({
		title: null,
		reasoningEffort: null,
		error: "retained",
		currentStepId: "save",
		outputArtifacts: [{ id: "artifact" }],
	})
	const step = { runId: "run", stepId: "save", stepType: "tool" }
	store.upsertPlaybookRunStep(
		{
			...step,
			timeoutSeconds: 30,
			requiresLlm: true,
			waitedForIdle: true,
			idempotencyKey: "key",
			error: "error",
			startedAt: 1,
			completedAt: 2,
			inputArtifacts: [1],
			outputArtifacts: [2],
			retryCount: 3,
			resumePolicy: "non_resumable",
		},
		5,
	)
	expect(store.upsertPlaybookRunStep(step, 6)).toMatchObject({
		timeoutSeconds: 30,
		requiresLlm: true,
		error: "error",
	})
	expect(
		store.upsertPlaybookRunStep(
			{
				...step,
				timeoutSeconds: undefined,
				requiresLlm: undefined,
				waitedForIdle: undefined,
				idempotencyKey: undefined,
				error: undefined,
				startedAt: undefined,
				completedAt: undefined,
				inputArtifacts: undefined,
				outputArtifacts: undefined,
				retryCount: undefined,
				resumePolicy: undefined,
			},
			7,
		),
	).toMatchObject({
		timeoutSeconds: null,
		requiresLlm: false,
		waitedForIdle: false,
		idempotencyKey: null,
		error: null,
		startedAt: null,
		completedAt: null,
		inputArtifacts: [1],
		outputArtifacts: [2],
		retryCount: 3,
		resumePolicy: "non_resumable",
	})
})
it.each([1e20, Number.MAX_VALUE])("returns available rows for a limit of %s without overflowing", (limit) => {
	expect(store.listPlaybookRuns(limit)).toEqual([])
	for (const id of ["one", "two"]) store.createPlaybookRun({ ...input(id), mode: "manual" }, 1)
	for (const at of [1, 2, 3]) store.appendPlaybookRunEvent("one", "note", { at }, null, at)
	expect(store.listPlaybookRuns(limit)).toHaveLength(2)
	expect(store.listPlaybookRunEvents("one", limit)).toHaveLength(3)
	expect(store.getPlaybookRun("two")?.id).toBe("two")
})
it.each([
	[Infinity, 2, 3],
	[NaN, 0, 0],
	[-Infinity, 1, 1],
])("preserves TypeScript pagination for a limit of %s", (limit, runCount, eventCount) => {
	for (const id of ["one", "two"]) store.createPlaybookRun({ ...input(id), mode: "manual" }, 1)
	for (const at of [1, 2, 3]) store.appendPlaybookRunEvent("one", "note", { at }, null, at)
	expect(store.listPlaybookRuns(limit)).toHaveLength(runCount)
	expect(store.listPlaybookRunEvents("one", limit)).toHaveLength(eventCount)
	expect(store.listPlaybookRunEvents("one", limit, 1)).toHaveLength(Math.min(eventCount, 2))
	expect(store.getPlaybookRun("two")?.id).toBe("two")
})
it.each([
	{ afterId: undefined, ids: [2, 3, 1] },
	{ afterId: Infinity, ids: [] },
	{ afterId: NaN, ids: [] },
	{ afterId: -Infinity, ids: [2, 3, 1] },
	{ afterId: 2, ids: [3, 1] },
	{ afterId: 1, ids: [] },
	{ afterId: 1.5, ids: [2, 3] },
	{ afterId: 999, ids: [] },
	{ afterId: 0, ids: [2, 3, 1] },
])("preserves TypeScript event paging for cursor $afterId", ({ afterId, ids }) => {
	store.createPlaybookRun({ ...input("run"), mode: "manual" }, 1)
	for (const at of [30, 10, 20]) store.appendPlaybookRunEvent("run", "note", { at }, null, at)
	expect(store.listPlaybookRunEvents("run", 20, afterId).map(({ id }) => id)).toEqual(ids)
	expect(store.listPlaybookRunEvents("run", 1, afterId).map(({ id }) => id)).toEqual(ids.slice(0, 1))
})
