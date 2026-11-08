import {
	domainQuery,
	domainQueryAsync,
	domainObservations,
	executionHostIdentity,
	registerExecutionHost,
	type DomainReply,
} from "../core/domain-client.ts"
import { currentUserId } from "../core/users.ts"
import { GoTransportError } from "../core/go-engine.ts"

interface LiveReply<T> extends DomainReply<T> {
	restoreLiveRuns?: boolean
}

function value<T>(reply: LiveReply<T>): T {
	if (reply.error)
		throw Object.assign(new Error(reply.error), {
			storage: reply.storage,
			code: reply.code,
			...(reply.status ? { status: reply.status, body: { message: reply.error } } : {}),
		})
	return reply.result
}

/** Selection and mutation policy live in Go; these callers carry native data. */
export function liveRunRead<T>(command: string, fields: Record<string, unknown> = {}, user = currentUserId()): T {
	const input = { domain: "live-runs", user, executionHost: executionHostIdentity, request: { command, ...fields } }
	const read = () => {
		let reply = domainQuery<T>(input) as LiveReply<T>
		if (reply.restoreLiveRuns) reply = domainQuery<T>({ ...input, observations: domainObservations() })
		return value(reply)
	}
	try {
		return read()
	} catch (error) {
		if (!(error instanceof GoTransportError && error.recoverable)) throw error
		return read()
	}
}

/** Await retained publication without blocking its physical callback listener. */
export async function liveRunReadAsync<T>(
	command: string,
	fields: Record<string, unknown> = {},
	signal?: AbortSignal,
): Promise<T> {
	return value(
		await domainQueryAsync<T>(
			{
				domain: "live-runs",
				executionHost: executionHostIdentity,
				waitForObservation: true,
				observations: domainObservations(),
				request: { command, ...fields },
			},
			undefined,
			signal,
		),
	)
}

const received = new Map<string, Set<string>>()
export function forgetLiveRunReceipts(user: string, id: string) {
	received.delete(`${user}:${id}`)
}
export async function liveRunWrite<T>(command: string, fields: Record<string, unknown> = {}, user = currentUserId()) {
	registerExecutionHost()
	const key = `${user}:${typeof fields.id === "string" ? fields.id : ""}`
	const receipts = received.get(key) ?? new Set<string>()
	received.set(key, receipts)
	const ack = [...receipts]
	receipts.clear()
	const callId = crypto.randomUUID()
	try {
		const reply = await domainQueryAsync<T>({
			domain: "live-runs",
			user,
			callId,
			executionHost: executionHostIdentity,
			request: { command, ...fields, ack },
		})
		const result = value(reply)
		if (typeof fields.id === "string") receipts.add(callId)
		return { result, state: reply.liveRun }
	} catch (error) {
		for (const id of ack) receipts.add(id)
		throw error
	}
}
