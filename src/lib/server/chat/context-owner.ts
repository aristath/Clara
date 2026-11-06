import { domainTransport, domainObservations, executionHostIdentity, type DomainReply } from "../core/domain-client.ts"
import { currentUserId } from "../core/users.ts"
import { encodeGoValues, decodeGoValues } from "../core/go-values.ts"
import { GoTransportError, decodeGoReply } from "../core/go-engine.ts"

function request(input: Record<string, unknown>) {
	const { source, conversation, agenda, media } = domainObservations()
	return encodeGoValues({
		...input,
		domain: "chat-context",
		user: currentUserId(),
		executionHost: executionHostIdentity,
		source,
		conversation,
		agenda,
		media,
	})
}
function result<T>(reply: DomainReply<T>): T {
	decodeGoValues(reply)
	domainObservations(reply)
	try {
		return decodeGoReply({ ...reply, value: reply.result })
	} catch (error) {
		if (reply.status !== undefined && error instanceof Error) Object.assign(error, { status: reply.status })
		throw error
	}
}

/** Data-only reads through the composed Core owners; cancellation closes the request. */
export async function contextOwner<T>(input: Record<string, unknown>, signal?: AbortSignal): Promise<T> {
	const read = async () => result(await domainTransport.async<DomainReply<T>>(request(input), signal))
	try {
		return await read()
	} catch (error) {
		if (signal?.aborted || !(error instanceof GoTransportError && error.recoverable)) throw error
		return read()
	}
}
/** Synchronous planning and text calculations never invoke providers or resolve media. */
export function contextOwnerSync<T>(input: Record<string, unknown>): T {
	const read = () => result(domainTransport<DomainReply<T>>(request(input)))
	try {
		return read()
	} catch (error) {
		if (!(error instanceof GoTransportError && error.recoverable)) throw error
		return read()
	}
}
