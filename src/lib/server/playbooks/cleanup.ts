import { mediaQuery } from "../chat/media-engine"
import { domainObservations, domainQueryAsync } from "../core/domain-client"

let ready = false
let stopped = false

/** Host readiness survives a replaceable Core; scheduling belongs to Go. */
export function playbookCleanupReady(): boolean {
	return ready
}

export function cleanupPlaybookHistory(now = Date.now()): Promise<number> {
	return mediaQuery.async({ op: "history-prune", now })
}

async function lifecycle(op: string): Promise<void> {
	const { media, conversation } = domainObservations()
	const reply = await domainQueryAsync({ domain: "media", request: { op }, media, conversation })
	if (reply.error) throw new Error(reply.error)
}

export function startPlaybookCleanup(): Promise<void> {
	if (stopped) return Promise.resolve()
	ready = true
	return lifecycle("history-start")
}

export function stopPlaybookCleanup(): Promise<void> {
	stopped = true
	ready = false
	return lifecycle("history-stop")
}
