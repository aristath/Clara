import { getAppHandle } from "$lib/server/core/app-store"

/** Finite reads from the M4 owner; Go applies public run-view policy. */
export function liveFacts(args: Record<string, unknown>) {
	const app = getAppHandle()
	if (args.command === "playbook-runs") return app.listPlaybookRuns(Number(args.limit))
	const id = typeof args.id === "string" ? args.id : ""
	if (args.command === "playbook-run") return app.getPlaybookRun(id)
	if (args.command === "playbook-detail")
		return {
			steps: app.listPlaybookRunSteps(id),
			events: app.listPlaybookRunEvents(id, Number(args.limit)),
		}
	throw new Error("Unknown live fact request")
}
