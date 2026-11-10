import {
	domainTransport,
	domainObservations,
	executionHostIdentity,
	type ConversationObservation,
} from "../core/domain-client.ts"
import { decodeGoReply } from "../core/go-engine.ts"

type Checkpoint = ConversationObservation
interface Reply<T> {
	value: T
	error?: string
	status?: number
	storage?: boolean
	sessionSummaries?: { version: number; records: unknown }
	checkpoint: Checkpoint
}

/** Opaque native observations survive replacement of the Go application owner. */
export function conversationObservations(state?: Checkpoint) {
	if (state) domainObservations({ conversation: state })
	return domainObservations().conversation
}
function remember<T>(reply: Reply<T>): T {
	conversationObservations(reply.checkpoint)
	if (reply.sessionSummaries) domainObservations({ sessionSummaries: reply.sessionSummaries })
	try {
		return decodeGoReply<T>(reply)
	} catch (error) {
		if (reply.storage && error instanceof Error) Object.assign(error, { storage: true })
		if (reply.status && error instanceof Error)
			Object.assign(error, { status: reply.status, body: { message: reply.error } })
		throw error
	}
}
function query<T>(request: Record<string, unknown>): T {
	return remember(
		domainTransport<Reply<T>>({
			domain: "conversations",
			request: { ...request, executionHost: executionHostIdentity },
			checkpoint: conversationObservations(),
			...(request.action === "application" ? { sessionSummaries: domainObservations().sessionSummaries } : {}),
		}),
	)
}
export const conversationQuery = Object.assign(query, {
	async: async <T>(request: Record<string, unknown>): Promise<T> =>
		remember(
			await domainTransport.async<Reply<T>>({
				domain: "conversations",
				request: { ...request, executionHost: executionHostIdentity },
				checkpoint: conversationObservations(),
				...(request.action === "application"
					? { sessionSummaries: domainObservations().sessionSummaries }
					: {}),
			}),
		),
})
