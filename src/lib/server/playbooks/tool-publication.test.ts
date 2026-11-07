import { expect, it, vi, afterEach } from "vitest"
import { driveExecution } from "./execution-driver"
import type { ExecutionStep } from "./execution-types"
import * as registry from "../tools/registry"
const step: ExecutionStep = {
	id: "tool",
	label: "Tool",
	type: "tool",
	config: { tool: "read_file", args: { path: "controlled" } },
}
const publication = {
	name: "read_file",
	callId: "actual-call",
	owner: { userId: "user-1", runId: "actual-run", workspace: "/tmp" },
}
afterEach(() => vi.restoreAllMocks())
it.each(["publish", "abandon"] as const)("acknowledges only a persisted M4 completion: %s", async (mode) => {
	let published = false
	const ack = vi.spyOn(registry, "acknowledgeTool").mockImplementation(() => {
		expect(published).toBe(true)
		return Promise.resolve()
	})
	const running = driveExecution({ steps: [step] }, undefined, async function* (call) {
		call.publications!.push(publication)
		await Promise.resolve()
		yield { type: "node:token", id: step.id, text: "accepted" }
		return "Saved result"
	})
	for (;;) {
		const frame = await running.next()
		if (frame.done) throw Error("Missing completion")
		if (frame.value.type === "node:complete") break
	}
	expect(ack).not.toHaveBeenCalled()
	if (mode === "publish") {
		published = true
		while (!(await running.next()).done) {
			/* consumer persisted the completion before resuming */
		}
		expect(ack).toHaveBeenCalledExactlyOnceWith(publication)
	} else {
		await running.return(undefined)
		expect(ack).not.toHaveBeenCalled()
	}
})
