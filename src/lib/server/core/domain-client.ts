import { join } from "node:path"
import { randomUUID } from "node:crypto"
import { setTimeout as sleep } from "node:timers/promises"
import { appRoot } from "./app-root.ts"
import { createGoQuery, GoTransportError } from "./go-engine.ts"
import { encodeGoValues, decodeGoValues, type SpecialNumber } from "./go-values.ts"
import { CLARA_DIR } from "./paths.ts"
import { currentUserId } from "./users.ts"
import { executionEffect } from "./execution-client.ts"

export let executionHostIdentity = ""
/** Unlock grants and effects belong to the actual surviving native lifetime. */
export function registerExecutionHost(): void {
	executionHostIdentity = executionEffect<{ host: string }>("jobProvider", { command: "list" }).host
}

export interface ConversationObservation {
	version: number
	guard: unknown
	host?: string
	grants?: unknown
}

interface Observation {
	owner: string
	version: number
	states: unknown[]
}
interface LiveRunObservation {
	id: string
	userId: string
	version: number
	[field: string]: unknown
}
export interface DomainReply<T> {
	liveRun?: LiveRunObservation
	headers?: Record<string, string>
	result: T
	error?: string
	name?: string
	code?: string
	errno?: number
	published?: boolean
	retryable?: boolean
	storage?: boolean
	status?: number
	syntax?: string
	dates?: string[]
	range?: boolean
	warnings?: string[]
	next?: Record<string, unknown>
	delay?: number
	source?: unknown
	definitionSources?: { owner: string; version: number; roots: unknown }
	agenda?: unknown
	media?: unknown
	chatCompaction?: unknown
	chatQueue?: unknown
	conversation?: ConversationObservation
	sessionSummaries?: { version: number; records: unknown }
	observation?: Observation
	numbers?: SpecialNumber[]
	json?: boolean
	codec?: Record<string, unknown>
	cwd?: string
	verbatimInputs?: string[]
}

export function domainOwnerAddress() {
	return { socketPath: join(CLARA_DIR, "core.sock"), path: "/_clara/domains" }
}
export const domainTransport = createGoQuery(
	() => JSON.stringify(domainOwnerAddress()),
	() => join(appRoot(), "scripts/core-owner-client.mjs"),
)
interface RetainedObservations extends Partial<DomainReply<unknown>> {
	active: Record<string, unknown>[]
	liveRuns?: LiveRunObservation[]
}
const preparingSettings = new Map<string, Promise<void>>()

// Concurrent HTTP connections may arrive out of order. Preserve this caller's
// issue order until Go has reserved each save; Go owns publication and recovery.
function settingsAdmission(request: Record<string, unknown>) {
	if (
		request.domain !== "settings" ||
		!["save-device", "save-editor", "set-subconscious", "save-user", "write-device"].includes(String(request.op))
	)
		return undefined
	const key = request.op === "save-user" ? `user:${String(request.user)}` : "device"
	const previous = preparingSettings.get(key)
	let release!: () => void
	const pending = new Promise<void>((resolve) => {
		release = resolve
	})
	preparingSettings.set(key, pending)
	return {
		previous,
		release: () => {
			if (preparingSettings.get(key) === pending) preparingSettings.delete(key)
			release()
		},
	}
}

// These are opaque Go-authored observations, not another evaluator or writer.
export function domainObservations(
	state?: Pick<
		DomainReply<unknown>,
		"source" | "definitionSources" | "observation" | "agenda" | "media" | "chatCompaction" | "chatQueue"
	> & {
		sessionSummaries?: { version: number; records: unknown }
		conversation?: ConversationObservation
		liveRun?: LiveRunObservation
		pending?: Record<string, unknown>
		settled?: string
		lookupCall?: string
		ackOnly?: boolean
		fields?: string[]
	},
) {
	return executionEffect<RetainedObservations>("domainObservations", state)
}

function remember<T>(reply: DomainReply<T>): DomainReply<T> {
	decodeGoValues(reply)
	const {
		source,
		definitionSources,
		observation,
		agenda,
		media,
		chatCompaction,
		chatQueue,
		conversation,
		sessionSummaries,
		liveRun,
	} = reply
	domainObservations({
		source,
		definitionSources,
		observation,
		agenda,
		media,
		chatCompaction,
		chatQueue,
		conversation,
		sessionSummaries,
		liveRun,
		ackOnly: true,
	})
	return reply
}

function input(request: Record<string, unknown>) {
	const fields = ["source", "definitionSources"]
	if (request.domain === "settings") fields.push("observation")
	if (request.domain === "conversation-tool") fields.push("conversation", "sessionSummaries")
	const { source, definitionSources, observation, conversation, sessionSummaries } = domainObservations({
		fields,
	})
	return encodeGoValues({
		...request,
		source,
		definitionSources,
		...(request.domain === "settings" ? { observation } : {}),
		...(request.domain === "conversation-tool" ? { conversation, sessionSummaries } : {}),
	})
}

function snapshot(request: Record<string, unknown>) {
	const retained = encodeGoValues(request)
	decodeGoValues(retained)
	delete (retained as Record<string, unknown>).numbers
	return retained
}

export async function domainQueryAsync<T>(
	request: Record<string, unknown>,
	deferred?: () => void,
	signal?: AbortSignal,
): Promise<DomainReply<T>> {
	const callId = typeof request.callId === "string" ? request.callId : randomUUID()
	request = snapshot({ ...request, user: request.user ?? currentUserId(), callId })
	const admission = settingsAdmission(request)
	if (admission) await admission.previous
	try {
		for (;;) {
			signal?.throwIfAborted()
			const prepared = input(request)
			domainObservations({ pending: prepared, ackOnly: true })
			try {
				const reply = remember(await domainTransport.async<DomainReply<T>>(prepared, signal))
				if (!reply.next) return reply
				if (reply.next.op === "publish") admission?.release()
				request = { ...reply.next, callId }
				if (reply.delay) {
					domainObservations({ pending: input(request), ackOnly: true })
					deferred?.()
					await sleep(reply.delay, undefined, { signal })
				}
			} catch (error) {
				signal?.throwIfAborted()
				if (!(error instanceof GoTransportError && error.recoverable)) throw error
				// An async owner can mirror an accepted continuation while this
				// transport is awaiting its reply. Keep that newer native receipt.

				request = {
					...snapshot(domainObservations({ lookupCall: callId }).active[0] ?? request),
					recovering: true,
				}
				domainObservations({ pending: input(request), ackOnly: true })
				deferred?.()
				await sleep(250, undefined, { signal })
			}
		}
	} finally {
		admission?.release()
		domainObservations({ settled: callId, ackOnly: true })
	}
}

export function domainQuery<T>(request: Record<string, unknown>): DomainReply<T> {
	const callId = typeof request.callId === "string" ? request.callId : randomUUID()
	request = snapshot({ ...request, user: request.user ?? currentUserId(), callId })
	let retained = false
	try {
		for (;;) {
			const prepared = input(request)
			domainObservations({ pending: prepared, ackOnly: true })
			const reply = remember(domainTransport<DomainReply<T>>(prepared))
			if (!reply.next) return reply
			request = { ...reply.next, callId }
			if (reply.delay) {
				domainObservations({ pending: input(request), ackOnly: true })
				throw new GoTransportError("Operation retained while its original storage recovers")
			}
		}
	} catch (error) {
		if (error instanceof GoTransportError && error.recoverable) {
			retained = true
			void domainQueryAsync({ ...request, recovering: true }).catch((error: unknown) =>
				console.warn("Domain operation retained; repair its original storage:", error),
			)
		}
		throw error
	} finally {
		if (!retained) domainObservations({ settled: callId, ackOnly: true })
	}
}
