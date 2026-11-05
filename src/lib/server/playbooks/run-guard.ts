import { interpretationCall } from "./interpretation-engine"

type PlaybookRunSource = "manual" | "queued" | "hook"

export interface ActivePlaybookRun {
	playbookId: string
	source: PlaybookRunSource
	runId: string
	title?: string
	startedAt: number
}

export class PlaybookAlreadyRunningError extends Error {
	constructor(readonly active: ActivePlaybookRun) {
		super(`Playbook "${active.playbookId}" is already running`)
		this.name = "PlaybookAlreadyRunningError"
	}
}

let state: Record<string, unknown> | undefined
const controllers = new Map<string, { token: number; abort: AbortController }>()
const releasedTokens = new Set<number>()
interface GuardReply {
	state: Record<string, unknown>
	active?: ActivePlaybookRun | null
	token?: number
	runs?: ActivePlaybookRun[]
}
function guard(op: string, fields: Record<string, unknown> = {}): GuardReply {
	const reply = interpretationCall<GuardReply>("run-guard", [state, { op, ...fields, released: [...releasedTokens] }])
	state = reply.state
	releasedTokens.clear()
	return reply
}

export function acquirePlaybookRun(
	playbookId: string,
	run: Omit<ActivePlaybookRun, "playbookId" | "startedAt"> & { startedAt?: number; abort?: AbortController },
): () => void {
	const { abort, ...record } = run
	const reply = guard("acquire", { playbookId, run: record, now: Date.now() })
	if (reply.active) throw new PlaybookAlreadyRunningError(reply.active)
	const token = reply.token!
	if (abort) controllers.set(playbookId, { token, abort })
	let released = false
	return () => {
		if (released) return
		released = true
		if (controllers.get(playbookId)?.token === token) controllers.delete(playbookId)
		releasedTokens.add(token)
		try {
			guard("release", { token })
		} catch (error) {
			console.warn("Completed playbook guard release retained for reconnect:", error)
		}
	}
}

export function getActivePlaybookRun(playbookId: string): ActivePlaybookRun | null {
	return guard("get", { playbookId }).active ?? null
}

export function abortActivePlaybookRun(playbookId: string, reason?: unknown): boolean {
	const abort = controllers.get(playbookId)?.abort
	if (!abort || abort.signal.aborted) return false
	abort.abort(reason)
	return true
}

export function abortAllPlaybookRuns(reason: unknown): void {
	for (const { abort } of controllers.values()) if (!abort.signal.aborted) abort.abort(reason)
}

export function listActivePlaybookRuns(): ActivePlaybookRun[] {
	return guard("list").runs!
}

export function playbookAlreadyRunningMessage(active: ActivePlaybookRun): string {
	const title = active.title ? ` (${active.title})` : ""
	return `Playbook "${active.playbookId}" is already running from ${active.source}${title}`
}
