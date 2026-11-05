import { expect, it, vi } from "vitest"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { PlaybookDefinition } from "$lib/types/playbook"

const host = vi.hoisted(() => ({
	definition: null as PlaybookDefinition | null,
	model: "fixture",
	status: "done",
	error: null as string | null,
	thrown: false,
	pumped: 0,
}))
vi.mock("./definitions", () => ({ getPlaybook: () => host.definition }))
vi.mock("../core/settings", () => ({ loadSettings: () => Promise.resolve({ defaultModel: host.model }) }))
vi.mock("./runner", () => ({
	pumpRun: async (id: string) => {
		host.pumped++
		if (host.thrown) throw new Error("host integration failed")
		const { getAppHandle } = await import("../core/app-store")
		getAppHandle().updatePlaybookRun(id, {
			status: host.status === "done" ? "succeeded" : host.status === "cancelled" ? "cancelled" : "failed",
			error: host.error,
		})
		return host.status
	},
}))
const definition: PlaybookDefinition = { id: "fixture", name: "Fixture", enabled: true, schedule: null, steps: [] }
const scenarios = [
	{ name: "queued" },
	{ name: "manual", manual: true },
	{ name: "matching resume", existing: "matching", started: true },
	{ name: "changed resume", existing: "changed", started: true },
	{ name: "missing hash", existing: "missing", started: true },
	{ name: "step history", existing: "changed", step: true },
	{ name: "fresh hash refresh", existing: "changed" },
	{ name: "missing definition", missing: true },
	{ name: "missing model", model: "" },
	{ name: "failed", status: "error", error: "Step failed" },
	{ name: "cancelled", status: "cancelled" },
	{ name: "thrown", thrown: true },
] as const
const fixture = "packages/playbook-runtime/testdata/queue-execution-predecessor.json"
const baseline = JSON.parse(readFileSync(fixture, "utf8")) as { cases: { name: string; result: unknown }[] }
for (const scenario of scenarios)
	it(scenario.name, async () => {
		vi.resetModules()
		const settings = scenario as {
			name: string
			manual?: boolean
			existing?: string
			started?: boolean
			step?: boolean
			missing?: boolean
			model?: string
			status?: string
			error?: string
			thrown?: boolean
		}
		host.definition = settings.missing ? null : definition
		host.model = settings.model ?? "fixture"
		host.status = settings.status ?? "done"
		host.error = settings.error ?? null
		host.thrown = settings.thrown ?? false
		host.pumped = 0
		const root = mkdtempSync(join(tmpdir(), "clara-queue-predecessor-"))
		const { createAppStore, __setAppHandleForTests } = await import("../core/app-store")
		const app = createAppStore(root)
		__setAppHandleForTests(app)
		const now = vi.spyOn(Date, "now").mockReturnValue(1000)
		const errorLog = vi.spyOn(console, "error").mockImplementation(() => undefined)
		const warnLog = vi.spyOn(console, "warn").mockImplementation(() => undefined)
		const infoLog = vi.spyOn(console, "info").mockImplementation(() => undefined)
		let worker: typeof import("./queue-worker") | undefined
		try {
			const { playbookContentHash } = await import("./hash")
			app.enqueueWorkItem({
				id: "work",
				scheduleId: `playbook:fixture:${settings.manual ? "manual" : "queue"}`,
				playbookId: "fixture",
				runAsUserId: "user-1",
				title: "Requested title",
				inputs: { source: "retained" },
				reasoningEffort: "medium",
			})
			if (settings.existing)
				app.createPlaybookRun({
					id: "work",
					playbookId: "fixture",
					playbookHash:
						settings.existing === "matching"
							? playbookContentHash(definition)
							: settings.existing === "missing"
								? undefined
								: "sha256:changed",
					mode: settings.manual ? "manual" : "queued",
					runAsUserId: "user-1",
					workItemId: "work",
					reasoningEffort: "high",
					...(settings.started ? { startedAt: 500 } : {}),
				})
			if (settings.started) app.updatePlaybookRun("work", { startedAt: 500 })
			if (settings.step)
				app.upsertPlaybookRunStep({
					runId: "work",
					stepId: "previous",
					stepType: "prompt",
					status: "succeeded",
				})
			worker = await import("./queue-worker")
			await worker.ensurePlaybookQueueStarted()
			await vi.waitFor(() => expect(worker!.readPlaybookQueueRuntimeState().pumping).toBe(false), {
				interval: 10,
			})
			expect({
				pumped: host.pumped,
				work: app.getWorkItem("work"),
				run: app.getPlaybookRun("work"),
				steps: app.listPlaybookRunSteps("work"),
				events: app.listPlaybookRunEvents("work"),
			}).toEqual(baseline.cases.find((c) => c.name === scenario.name)!.result)
		} finally {
			await worker?.stopPlaybookQueue()
			app.close()
			__setAppHandleForTests(null)
			rmSync(root, { recursive: true, force: true })
			now.mockRestore()
			errorLog.mockRestore()
			warnLog.mockRestore()
			infoLog.mockRestore()
		}
	})
