import { expect, it, vi } from "vitest"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { PlaybookDefinition } from "$lib/types/playbook"
const host = vi.hoisted(() => ({ definition: null as PlaybookDefinition | null, pumped: 0, withOutput: true }))
vi.mock("./definitions", () => ({ getPlaybook: () => host.definition, lintPlaybook: () => ({ ok: true, errors: [] }) }))
vi.mock("./live-run-streams", () => ({ startLiveRunStream: () => undefined }))
vi.mock("./runner", () => ({
	pumpRun: async (id: string) => {
		host.pumped++
		const { getAppHandle } = await import("../core/app-store")
		const app = getAppHandle()
		if (host.withOutput) {
			app.appendPlaybookRunEvent(
				id,
				"node:complete",
				{ type: "node:complete", id: "work", label: "Work", output: "nested output" },
				"work",
			)
			app.upsertPlaybookRunStep({ runId: id, stepId: "work", stepType: "shell", status: "succeeded" })
		}
		app.updatePlaybookRun(id, { status: "succeeded" })
		return "done"
	},
}))
const definition: PlaybookDefinition = { id: "child", name: "Child", enabled: true, schedule: null, steps: [] }
const names = [
	"fresh",
	"completed replay",
	"failed",
	"cancelled",
	"changed definition",
	"changed inputs",
	"changed reasoning",
	"changed user",
	"permission metadata",
	"tool origin",
	"missing output",
]
const fixture = "packages/playbook-runtime/testdata/nested-execution-predecessor.json"
const baseline = JSON.parse(readFileSync(fixture, "utf8")) as { cases: { name: string; result: unknown }[] }
for (const name of names)
	it(name, async () => {
		vi.resetModules()
		host.definition = definition
		host.pumped = 0
		host.withOutput = name !== "missing output"
		const root = mkdtempSync(join(tmpdir(), "clara-nested-predecessor-"))
		const { createAppStore, __setAppHandleForTests } = await import("../core/app-store")
		const app = createAppStore(root)
		__setAppHandleForTests(app)
		const { runWithUserContext } = await import("../core/users")
		const now = vi.spyOn(Date, "now").mockReturnValue(1000)
		try {
			app.createPlaybookRun({ id: "parent", playbookId: "parent", mode: "manual", runAsUserId: "user-1" })
			const { runNestedPlaybook } = await import("./nested-playbook")
			const request: Parameters<typeof runNestedPlaybook>[0] = {
				parentRunId: "parent",
				callId: "call:0",
				playbookId: "child",
				inputs: { source: "original" },
				settings: {} as never,
				reasoningEffort: "medium",
				stack: ["parent"],
				onEvent: () => undefined,
				...(name === "tool origin" ? { toolJobId: "job-origin" } : {}),
				...(name === "permission metadata"
					? { toolPermissionScope: { profile: "playbooks", sessionId: "session", settings: {} } as never }
					: {}),
			}
			const invoke = async (user = "user-1") => {
				try {
					return { value: await runWithUserContext(user, () => runNestedPlaybook(request)) }
				} catch (error) {
					return { error: (error as Error).message }
				}
			}
			let result = await invoke()
			const child = app.listPlaybookRuns().find((run) => run.id !== "parent")!
			if (!["fresh", "permission metadata", "tool origin", "missing output"].includes(name)) {
				if (name === "failed" || name === "cancelled")
					app.updatePlaybookRun(child.id, {
						status: name === "failed" ? "failed" : "cancelled",
						error: `previous ${name}`,
					})
				if (name === "changed definition")
					host.definition = {
						...definition,
						steps: [{ id: "new", type: "shell", label: "New", config: { command: "printf new" } }],
					}
				if (name === "changed inputs") request.inputs = { source: "changed" }
				if (name === "changed reasoning") request.reasoningEffort = "high"
				result = await invoke(name === "changed user" ? "other" : "user-1")
			}
			expect({
				...result,
				pumped: host.pumped,
				runs: app.listPlaybookRuns(),
				steps: app.listPlaybookRunSteps(child.id),
				childEvents: app.listPlaybookRunEvents(child.id),
				parentEvents: app.listPlaybookRunEvents("parent"),
			}).toEqual(baseline.cases.find((row) => row.name === name)!.result)
		} finally {
			app.close()
			__setAppHandleForTests(null)
			rmSync(root, { recursive: true, force: true })
			now.mockRestore()
		}
	})
