import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { createAppStore, __setAppHandleForTests } from "../../core/app-store"
import { closePlaybookFiles } from "./files"
import { startManualPlaybookRun } from "../manual-runs"
import { enqueuePlaybookRun } from "../queue"
import { wakePlaybookQueue } from "../queue-worker"
import { emitToLiveRunStream, finishLiveRunStream, getLiveRunStream } from "../live-run-streams"

const fault = vi.hoisted(() => ({
	phase: "",
	directory: "",
	id: "",
	failures: 0,
	afterPublished: undefined as (() => void) | undefined,
}))
vi.mock("./engine", async (importOriginal) => {
	const actual = await importOriginal<typeof import("./engine")>()
	return {
		...actual,
		playbookQuery: (request: Record<string, unknown>) => {
			if (request.op !== "commit" || request.directory !== fault.directory || !fault.phase)
				return actual.playbookQuery(request)
			const phase = fault.phase
			fault.phase = ""
			fault.failures++
			const prepared = request.prepared as {
				operation: { writes: Record<string, { value: { id: string } }> }
			}
			fault.id = Object.entries(prepared.operation.writes).find(
				([path]) => path.startsWith("queue/") && path.endsWith("/meta.json"),
			)![1].value.id
			if (phase === "after") {
				actual.playbookQuery(request)
				fault.afterPublished?.()
				throw new Error("reply lost after durable admission")
			}
			const pending = join(fault.directory, "pending")
			const saved = pending + ".saved"
			renameSync(pending, saved)
			writeFileSync(pending, "journal temporarily unavailable")
			try {
				return actual.playbookQuery(request)
			} finally {
				rmSync(pending)
				renameSync(saved, pending)
			}
		},
	}
})
vi.mock("../definitions", () => {
	const playbook = { id: "test", name: "Test", enabled: true, schedule: null, steps: [] }
	return {
		getPlaybook: () => playbook,
		getPlaybookByName: () => playbook,
		lintPlaybook: () => ({ ok: true, errors: [], warnings: [] }),
	}
})
vi.mock("../../core/settings", () => ({ loadSettings: () => Promise.resolve({ defaultModel: "test-model" }) }))
vi.mock("../queue-worker", () => ({
	ensurePlaybookQueueStarted: () => Promise.resolve(),
	wakePlaybookQueue: vi.fn(),
}))

let root: string
let app: ReturnType<typeof createAppStore>
beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "clara-playbook-admission-"))
	app = createAppStore(root)
	__setAppHandleForTests(app)
	fault.directory = join(root, "playbook-runtime")
	fault.failures = 0
	fault.id = ""
	vi.useFakeTimers()
})
afterEach(async () => {
	await vi.advanceTimersByTimeAsync(5 * 60 * 1000)
	vi.useRealTimers()
	vi.restoreAllMocks()
	vi.mocked(wakePlaybookQueue).mockClear()
	fault.phase = ""
	fault.afterPublished = undefined
	__setAppHandleForTests(null)
	closePlaybookFiles()
	rmSync(root, { recursive: true, force: true })
})

it.each(["before", "after"] as const)(
	"retains manual admission %s publication and returns the original receipt",
	async (phase) => {
		fault.phase = phase
		fault.afterPublished = () => {
			emitToLiveRunStream("manual-job", { type: "node:complete", id: "step", output: "already finished" })
			finishLiveRunStream("manual-job", "done")
		}
		const create = vi.spyOn(app, "createPlaybookRun")
		const enqueue = vi.spyOn(app, "enqueueWorkItem")
		let settled = false
		const admission = startManualPlaybookRun({
			playbookId: "test",
			runId: "manual-job",
			triggeringUserId: "user-1",
		}).finally(() => {
			settled = true
		})
		await vi.advanceTimersByTimeAsync(0)
		expect(fault.failures).toBe(1)
		expect(settled).toBe(false)
		expect(wakePlaybookQueue).not.toHaveBeenCalled()
		expect(getLiveRunStream("manual-job")?.status).toBe(phase === "after" ? "done" : "running")
		await vi.advanceTimersByTimeAsync(3000)
		expect(await admission).toEqual({ playbookRunId: "manual-job" })
		expect(fault.id).toBe("manual-job")
		expect(create).toHaveBeenCalledOnce()
		expect(enqueue).toHaveBeenCalledOnce()
		expect(app.listWorkItems().map(({ id }) => id)).toEqual(["manual-job"])
		expect(app.listPlaybookRuns().map(({ id }) => id)).toEqual(["manual-job"])
		expect(wakePlaybookQueue).toHaveBeenCalledOnce()
		if (phase === "after") {
			expect(getLiveRunStream("manual-job")?.status).toBe("done")
			expect(getLiveRunStream("manual-job")?.events.join("")).toContain("already finished")
		}
	},
)

it.each(["before", "after"] as const)(
	"retains queued admission %s publication without generating another job",
	async (phase) => {
		fault.phase = phase
		const enqueue = vi.spyOn(app, "enqueueWorkItem")
		let settled = false
		const admission = enqueuePlaybookRun({ playbook: "test", runAsUserId: "user-1" }, 10).finally(() => {
			settled = true
		})
		await vi.advanceTimersByTimeAsync(0)
		expect(fault.failures).toBe(1)
		expect(settled).toBe(false)
		await vi.advanceTimersByTimeAsync(3000)
		const item = await admission
		expect(item.id).toBe(fault.id)
		expect(enqueue).toHaveBeenCalledOnce()
		expect(app.listWorkItems().map(({ id }) => id)).toEqual([item.id])
	},
)
