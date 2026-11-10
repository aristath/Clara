import { legacyHelperHost } from "../../../server/legacy-lifecycle"
import { domainQuery, domainQueryAsync } from "../core/domain-client"

interface QueueState {
	started: boolean
	starting: boolean
	pumping: boolean
	pumpingStartedAt: number | null
	lastStartError: string | null
	runningPlaybookIds: string[]
	activePlaybookRuns: unknown[]
}

// Temporary data-only callers; Go owns supervision, retries and all queue state.
async function queue(command: string): Promise<void> {
	const reply = await domainQueryAsync({
		domain: "playbook-queue",
		command,
		...(command === "drain" ? { helperHost: legacyHelperHost } : {}),
	})
	if (reply.error) throw new Error(reply.error)
}
export const stopPlaybookQueue = () => queue("stop")
export const drainPlaybookQueue = () => queue("drain")
export function readPlaybookQueueRuntimeState(): QueueState {
	const reply = domainQuery<QueueState>({ domain: "playbook-queue", command: "read" })
	if (reply.error) throw new Error(reply.error)
	return reply.result
}
