import { randomUUID } from "node:crypto"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { runWithUserContext } from "$lib/server/core/users"
import { executionEffect } from "$lib/server/core/execution-client"
import { jobProviderEffect } from "./native-physical-test-support"

let run: string
const retained: { id: string; receipt: unknown }[] = []
const provider = (args: Record<string, unknown>) => runWithUserContext("user-1", () => jobProviderEffect(args))
const read = <T>(method: string, ...args: unknown[]) => executionEffect<T>("playbookRuntime", { method, args })
async function publish(operations: { method: string; args: unknown[] }[]) {
	const id = randomUUID()
	const start = {
		command: "start",
		id,
		input: {
			operation: "tool-effect",
			job: { id: `playbook-record:${id}`, direct: true, owner: { userId: "user-1" } },
			effect: { kind: "playbook-record", operations },
		},
	}
	await provider(start)
	let accepted!: Record<string, unknown>
	await vi.waitFor(async () => {
		accepted = await provider({ command: "status", id })
		expect(accepted.status).toBe("done")
	})
	retained.push({ id, receipt: accepted.receipt })
	expect(accepted.failure).toBeUndefined()
	return { id, start, accepted }
}

beforeEach(async () => {
	run = randomUUID()
	await publish([
		{
			method: "createPlaybookRun",
			args: [{ id: run, playbookId: "fixture", mode: "manual", runAsUserId: "user-1" }, 1],
		},
	])
})
afterEach(async () => {
	for (const { id, receipt } of retained.splice(0)) await provider({ command: "ack", id, receipt })
})

it("retains a canonical event publication through a lost reply without appending it again", async () => {
	const { id, start, accepted } = await publish([
		{
			method: "recordExecutionEvent",
			args: [
				run,
				{ type: "node:complete", id: "action", label: "Action", output: "accepted once" },
				{},
				null,
				false,
				2,
			],
		},
	])
	expect(read("listPlaybookRunEvents", run)).toHaveLength(1)
	expect(read("getPlaybookStepOutput", run, "action")).toBe("accepted once")
	expect(await provider(start)).toEqual(accepted)
	expect(read("listPlaybookRunEvents", run)).toHaveLength(1)
	expect(await runWithUserContext("other", () => jobProviderEffect({ command: "status", id }))).toMatchObject({
		status: "missing",
	})
	expect(await provider({ command: "ack", id, receipt: "wrong" })).toEqual(accepted)
	expect(await provider({ command: "ack", id, receipt: accepted.receipt })).toMatchObject({ status: "missing" })
})

it("keeps an update and its event in the existing atomic transaction", async () => {
	const { accepted } = await publish([
		{ method: "updatePlaybookRun", args: [run, { status: "running", startedAt: 2 }, 2] },
		{ method: "appendPlaybookRunEvent", args: [run, "run_start", { resumed: false }, null, 2] },
	])
	// Void crosses the JSON transport as null; canonical records are unchanged.
	expect(accepted.value).toEqual([expect.objectContaining({ status: "running" }), null])
	expect(read<{ status: string }>("getPlaybookRun", run).status).toBe("running")
	expect(read("listPlaybookRunEvents", run)).toMatchObject([{ eventType: "run_start", payload: { resumed: false } }])
})
