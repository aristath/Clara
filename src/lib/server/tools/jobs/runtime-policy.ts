import { conversationQuery } from "../../chat/conversation-engine.ts"
import { GoTransportError } from "../../core/go-engine.ts"
import { legacyMemoryToolNames, songyaWriteToolNames } from "../../memory/active"
import { workflowNames } from "../workflows/spec"

export interface JobRuntimeFacts {
	legacy?: boolean
	initializing?: boolean
}

export function jobFacts(facts: JobRuntimeFacts = {}) {
	return {
		...facts,
		legacyNames: [...legacyMemoryToolNames],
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
