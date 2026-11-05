import { conversationQuery } from "../../chat/conversation-engine.ts"
import { GoTransportError } from "../../core/go-engine.ts"
import { songyaWriteToolNames } from "../../memory/songya"
import { workflowNames } from "../workflows/spec"

export interface JobRuntimeFacts {
	initializing?: boolean
}

export function jobFacts(facts: JobRuntimeFacts = {}) {
	return {
		...facts,
		songyaWrites: [...songyaWriteToolNames],
		workflows: [...workflowNames],
	}
}

/** Pure decisions retry without touching callbacks or the host's live leases. */
export function jobPolicy<T>(command: string, input: unknown, facts: JobRuntimeFacts = {}): T {
	const request = {
		op: "job-policy",
		command,
		input,
		facts: jobFacts(facts),
	}
	try {
		return conversationQuery(request)
	} catch (error) {
		if (!(error instanceof GoTransportError && error.recoverable)) throw error
		return conversationQuery(request)
	}
}
