import { randomUUID } from "node:crypto"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { __setAppHandleForTests, createAppStore, type AppHandle } from "$lib/server/core/app-store"
import { runWithUserContext } from "$lib/server/core/users"
import { jobProviderEffect } from "./job-effects"
import { playbookRecordEffect } from "./playbook-record-effect"

let root: string
let app: AppHandle
const retained: { id: string; receipt: unknown }[] = []
const provider = (args: Record<string, unknown>) => runWithUserContext("user-1", () => jobProviderEffect(args))

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "clara-native-playbook-records-"))
	app = createAppStore(root)
	__setAppHandleForTests(app)
	app.createPlaybookRun({ id: "run", playbookId: "fixture", mode: "manual", runAsUserId: "user-1" }, 1)
})

afterEach(async () => {
	for (const { id, receipt } of retained.splice(0)) await provider({ command: "ack", id, receipt })
	__setAppHandleForTests(null)
	app.close()
	rmSync(root, { recursive: true, force: true })
})

it("retains a canonical event publication through a lost reply without appending it again", async () => {
	const id = randomUUID()
	const input = {
		operation: "tool-effect",
		job: { id: `playbook-record:${id}`, direct: true, owner: { userId: "user-1" } },
		effect: {
			kind: "playbook-record",
			operations: [
				{
					method: "recordExecutionEvent",
					args: [
						"run",
						{ type: "node:complete", id: "action", label: "Action", output: "accepted once" },
						{},
						null,
						false,
						2,
					],
				},
			],
		},
	}
	const start = { command: "start", id, input }
	await provider(start) // Discard the publication's transport reply.
	let accepted!: Record<string, unknown>
	await vi.waitFor(async () => {
		accepted = await provider({ command: "status", id })
		expect(accepted.status).toBe("done")
	})
	retained.push({ id, receipt: accepted.receipt })
	expect(accepted.failure).toBeUndefined()
	expect(app.listPlaybookRunEvents("run")).toHaveLength(1)
	expect(app.getPlaybookStepOutput("run", "action")).toBe("accepted once")
	expect(await provider(start)).toEqual(accepted)
	expect(app.listPlaybookRunEvents("run")).toHaveLength(1)
	expect(await runWithUserContext("other", () => jobProviderEffect({ command: "status", id }))).toMatchObject({
		status: "missing",
	})
	expect(await provider({ command: "ack", id, receipt: "wrong" })).toEqual(accepted)
	expect(await provider({ command: "ack", id, receipt: accepted.receipt })).toMatchObject({ status: "missing" })
})

it("keeps an update and its event in the existing atomic transaction", async () => {
	await expect(
		playbookRecordEffect([
			{ method: "updatePlaybookRun", args: ["run", { status: "running", startedAt: 2 }, 2] },
			{ method: "appendPlaybookRunEvent", args: ["run", "run_start", { resumed: false }, null, 2] },
		]),
	).resolves.toEqual([expect.objectContaining({ status: "running" }), undefined])
	expect(app.getPlaybookRun("run")?.status).toBe("running")
	expect(app.listPlaybookRunEvents("run")).toMatchObject([{ eventType: "run_start", payload: { resumed: false } }])
})
