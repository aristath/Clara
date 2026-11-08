import { domainQueryAsync } from "../core/domain-client"

let starting: Promise<void> | undefined

async function lifecycle(command: string): Promise<void> {
	const reply = await domainQueryAsync({ domain: "chat-background", command })
	if (reply.error) throw new Error(reply.error)
}

/** Announce application readiness; the native owner schedules and runs compaction. */
export function startChatCompaction(): Promise<void> {
	if (!starting) {
		starting = lifecycle("start-compaction")
		void starting.catch((error: unknown) => console.warn("Chat compaction start deferred:", error))
	}
	return starting
}

export async function stopChatCompaction(): Promise<void> {
	if (!starting) return
	await starting.catch(() => undefined)
	await lifecycle("stop-compaction")
	starting = undefined
}
