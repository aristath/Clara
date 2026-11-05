import { join } from "node:path"
import { randomUUID } from "node:crypto"
import { setTimeout as sleep } from "node:timers/promises"
import { appRoot } from "./app-root.ts"
import { createGoQuery, GoTransportError } from "./go-engine.ts"
import { encodeGoValues, decodeGoValues, type SpecialNumber } from "./go-values.ts"
import { CLARA_DIR } from "./paths.ts"
import { currentUserId } from "./users.ts"

interface Observation {
	owner: string
	version: number
	states: unknown[]
}
export interface DomainReply<T> {
	result: T
	error?: string
	code?: string
	errno?: number
	published?: boolean
	retryable?: boolean
	status?: number
	syntax?: string
	dates?: string[]
	range?: boolean
	warnings?: string[]
	next?: Record<string, unknown>
	delay?: number
	source?: unknown
	observation?: Observation
	numbers?: SpecialNumber[]
	json?: boolean
	codec?: Record<string, unknown>
	cwd?: string
}

export function domainOwnerAddress() {
	return { socketPath: join(CLARA_DIR, "core.sock"), path: "/_clara/domains" }
}
export const domainTransport = createGoQuery(
	() => JSON.stringify(domainOwnerAddress()),
	() => join(appRoot(), "scripts/core-owner-client.mjs"),
)
let source: unknown
let observation: Observation | undefined
const active = new Map<string, Record<string, unknown>>()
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
	state?: Pick<DomainReply<unknown>, "source" | "observation"> & {
		pending?: Record<string, unknown>
		settled?: string
	},
) {
	if (state) remember({ result: undefined, source: state.source, observation: state.observation })
	if (state?.pending && typeof state.pending.callId === "string") active.set(state.pending.callId, state.pending)
	if (state?.settled) active.delete(state.settled)
	return { source, observation, active: [...active.values()] }
}

function remember<T>(reply: DomainReply<T>): DomainReply<T> {
	decodeGoValues(reply)
	source ??= reply.source
	if (reply.observation) {
		const incoming = reply.observation
		const born = Number(incoming.owner.split(":")[1])
		const previousBorn = observation && Number(observation.owner.split(":")[1])
		if (
			!observation ||
			(incoming.owner === observation.owner && incoming.version >= observation.version) ||
			(incoming.owner !== observation.owner && !(Number.isFinite(previousBorn) && born < previousBorn!))
		)
			observation = incoming
	}
	return reply
}

function input(request: Record<string, unknown>) {
	return encodeGoValues({ ...request, source, ...(request.domain === "settings" ? { observation } : {}) })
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
): Promise<DomainReply<T>> {
	const callId = typeof request.callId === "string" ? request.callId : randomUUID()
	request = snapshot({ ...request, user: request.user ?? currentUserId(), callId })
	const admission = settingsAdmission(request)
	if (admission) await admission.previous
	try {
		for (;;) {
			active.set(callId, input(request))
			try {
				const reply = remember(await domainTransport.async<DomainReply<T>>(input(request)))
				if (!reply.next) return reply
				if (reply.next.op === "publish") admission?.release()
				request = { ...reply.next, callId }
				active.set(callId, input(request))
				if (reply.delay) {
					deferred?.()
					await sleep(reply.delay)
				}
			} catch (error) {
				if (!(error instanceof GoTransportError && error.recoverable)) throw error
				// Retain the exact Go continuation before attempting publication.
				request = { ...request, recovering: true }
				active.set(callId, input(request))
				deferred?.()
				await sleep(250)
			}
		}
	} finally {
		admission?.release()
		active.delete(callId)
	}
}

export function domainQuery<T>(request: Record<string, unknown>): DomainReply<T> {
	const callId = typeof request.callId === "string" ? request.callId : randomUUID()
	request = snapshot({ ...request, user: request.user ?? currentUserId(), callId })
	let retained = false
	try {
		for (;;) {
			active.set(callId, input(request))
			const reply = remember(domainTransport<DomainReply<T>>(input(request)))
			if (!reply.next) return reply
			request = { ...reply.next, callId }
			active.set(callId, input(request))
			if (reply.delay) throw new GoTransportError("Operation retained while its original storage recovers")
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
		if (!retained) active.delete(callId)
	}
}
