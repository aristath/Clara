import { afterEach, it, expect, vi } from "vitest"
import { mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { createAppStore, __setAppHandleForTests } from "../../core/app-store"
import { closePlaybookFiles } from "./files"
import { pumpRun } from "../runner"
import type { PlaybookDefinition } from "$lib/types/playbook"
import type { Settings } from "$lib/types/settings"
const engine = vi.hoisted(() => ({ effects: 0, failOutputCommit: false, failedCommits: 0 }))
vi.mock("./engine", async (importOriginal) => {
	const actual = await importOriginal<typeof import("./engine")>()
	return {
		...actual,
		playbookQuery: (request: Record<string, unknown>) => {
			const writes = (request.prepared as { operation?: { writes?: Record<string, unknown> } } | undefined)
				?.operation?.writes
			if (
				engine.failOutputCommit &&
				request.op === "commit" &&
				writes &&
				Object.keys(writes).some((path) => path.endsWith("/output.json"))
			) {
				engine.failOutputCommit = false
				engine.failedCommits++
				return { error: { kind: "pending", message: "temporary disk error" } }
			}
			return actual.playbookQuery(request)
		},
	}
})
vi.mock("../activity", () => ({ emitPlaybookActivity: vi.fn(), emitPlaybookExecutionActivity: vi.fn() }))
vi.mock("../executor", () => ({
	playbookToExecutionTarget: () => ({ steps: [{ id: "save", type: "tool", resumePolicy: "non_resumable" }] }),
	executePlaybook: function* (
		_p: unknown,
		_s: unknown,
		_a: unknown,
		_i: unknown,
		_r: unknown,
		resume: { completedOutputs: Map<string, string> } | undefined,
	) {
		if (!resume?.completedOutputs.has("save")) {
			yield { type: "node:start", id: "save", label: "Save" }
			engine.effects++
			yield { type: "node:complete", id: "save", label: "Save", output: '{"asset_id":"same-asset"}' }
		}
		yield { type: "done" }
	},
}))
let root: string | undefined
afterEach(() => {
	vi.useRealTimers()
	vi.restoreAllMocks()
	__setAppHandleForTests(null)
	closePlaybookFiles()
	if (root) rmSync(root, { recursive: true, force: true })
	engine.effects = 0
	engine.failOutputCommit = false
	engine.failedCommits = 0
})
it("holds the completion event through a failed disk save and reuses it on restart", async () => {
	root = mkdtempSync(join(tmpdir(), "clara-playbook-runner-"))
	const app = createAppStore(root)
	__setAppHandleForTests(app)
	app.enqueueWorkItem({ id: "run", scheduleId: "manual", playbookId: "test", runAsUserId: "user-1" })
	app.claimNextWorkItem()
	app.markWorkItemRunning("run")
	app.createPlaybookRun({ id: "run", playbookId: "test", mode: "manual", runAsUserId: "user-1", workItemId: "run" })
	engine.failOutputCommit = true
	vi.useFakeTimers()
	const playbook: PlaybookDefinition = { id: "test", name: "Test", enabled: true, schedule: null, steps: [] }
	const settings = {
		defaultModel: "mock",
		llmBaseUrl: "http://mock.invalid",
		llmApiKey: "mock",
		mcpServers: [],
		contextSize: 0,
		workspace: root,
	} satisfies Settings
	const write = vi.fn(() => {
		throw new Error("disconnected viewer")
	})
	const running = pumpRun("run", playbook, settings, { abort: new AbortController() }, write, {
		durablePlaybookRunId: "run",
	})
	await vi.advanceTimersByTimeAsync(4000)
	expect(await running).toBe("done")
	expect(engine.effects).toBe(1)
	expect(engine.failedCommits).toBe(1)
	expect(app.getWorkItem("run")?.status).toBe("done")
	expect(app.listPlaybookRunEvents("run").filter((event) => event.eventType === "node:complete")).toHaveLength(1)
	app.close()
	const reopened = createAppStore(root)
	__setAppHandleForTests(reopened)
	expect(
		await pumpRun("run", playbook, settings, { abort: new AbortController() }, vi.fn(), {
			durablePlaybookRunId: "run",
		}),
	).toBe("done")
	expect(engine.effects).toBe(1)
	expect(engine.failedCommits).toBe(1)
})
