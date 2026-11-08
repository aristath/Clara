import { afterEach, it, expect, vi } from "vitest"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { createAppStore, __setAppHandleForTests } from "../../core/app-store"
import { closePlaybookFiles } from "./files"
import { pumpRun } from "../runner"
import { startLiveRunStream } from "../live-run-streams"
import type { PlaybookDefinition } from "$lib/types/playbook"
import type { Settings } from "$lib/types/settings"
const engine = vi.hoisted(() => ({ failOutputCommit: false, failedCommits: 0 }))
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
let root: string | undefined
afterEach(() => {
	vi.restoreAllMocks()
	__setAppHandleForTests(null)
	closePlaybookFiles()
	if (root) rmSync(root, { recursive: true, force: true })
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
	const marker = join(root, "physical-effects")
	const playbook: PlaybookDefinition = {
		id: "test",
		name: "Test",
		enabled: true,
		schedule: null,
		cwd: root,
		steps: [
			{
				id: "save",
				type: "shell",
				resumePolicy: "non_resumable",
				config: { command: `printf x >> '${marker}'; printf '%s' '{"asset_id":"same-asset"}'` },
			},
		],
	}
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
	startLiveRunStream("run")
	const running = pumpRun("run", playbook, settings, { abort: new AbortController() }, write, {
		durablePlaybookRunId: "run",
	})
	expect(await running).toBe("done")
	expect(readFileSync(marker, "utf8")).toBe("x")
	expect(write).toHaveBeenCalledOnce()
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
	expect(readFileSync(marker, "utf8")).toBe("x")
	expect(engine.failedCommits).toBe(1)
})
