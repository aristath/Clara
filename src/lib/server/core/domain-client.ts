import { join } from "node:path"
import { randomUUID } from "node:crypto"
import { setTimeout as sleep } from "node:timers/promises"
import { appRoot } from "./app-root.ts"
import { createGoQuery, GoTransportError } from "./go-engine.ts"
import { encodeGoValues, decodeGoValues, type SpecialNumber } from "./go-values.ts"
import { CLARA_DIR } from "./paths.ts"
import { currentUserId } from "./users.ts"

export let executionHostIdentity = ""
/** Only the long-lived execution server binds the lifetime of unlock grants. */
export function registerExecutionHost(): void {
	executionHostIdentity ||= randomUUID()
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
interface AgendaObservation {
	automations?: Record<string, unknown>
	automationRecords?: Record<string, Record<string, boolean>>
	owner: string
	version: number
	eventRecords: Record<string, number[]>
	todoRecords: Record<string, Record<string, boolean>>
	events: Record<string, unknown>
	todos: Record<string, unknown>
}
let agenda: AgendaObservation | undefined
interface MediaObservation {
	owner: string
	version: number
	directories: Record<string, unknown>
}
let media: MediaObservation | undefined
let chatCompaction: { owner: string; version: number } | undefined
let chatQueue: { owner: string; version: number } | undefined
let sessionSummaries: { version: number; records: unknown } | undefined
let conversation: ConversationObservation | undefined
const liveRuns = new Map<string, LiveRunObservation>()
let definitionSources: DomainReply<unknown>["definitionSources"]
let source: unknown
let observation: Observation | undefined
const active = new Map<string, Record<string, unknown>>()
const preparingSettings = new Map<string, Promise<void>>()

function rememberLiveRun(state: LiveRunObservation) {
	const key = `${state.userId}:${state.id}`
	const previous = liveRuns.get(key)
	if (!previous || state.version >= previous.version) liveRuns.set(key, state)
}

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
	},
) {
	if (state && !state.lookupCall) {
		remember({
			result: undefined,
			source: state.source,
			definitionSources: state.definitionSources,
			observation: state.observation,
			agenda: state.agenda,
			media: state.media,
			chatCompaction: state.chatCompaction,
			chatQueue: state.chatQueue,
		})
		if (state.pending && typeof state.pending.callId === "string") {
			// A delayed registration cannot replace an accepted native reply,
			// including the raw model result retained before its presentation.
			const previous = active.get(state.pending.callId)
			const model = previous?.nativeModel as { operation?: unknown; reply?: unknown } | undefined
			const nextModel = state.pending.nativeModel as typeof model
			const olderModel =
				model?.reply && (!nextModel || (nextModel.operation === model.operation && !nextModel.reply))
			if (state.pending.completed || (!previous?.completed && !olderModel))
				active.set(state.pending.callId, state.pending)
		}
		if (state.settled) active.delete(state.settled)
		if (state.sessionSummaries && (!sessionSummaries || state.sessionSummaries.version >= sessionSummaries.version))
			sessionSummaries = state.sessionSummaries
		if (state.conversation && (!conversation || state.conversation.version >= conversation.version))
			conversation = state.conversation
		if (state.liveRun) rememberLiveRun(state.liveRun)
	}
	const checkpoint = state?.lookupCall
		? {}
		: {
				source,
				definitionSources,
				observation,
				agenda,
				media,
				chatCompaction,
				chatQueue,
				conversation,
				sessionSummaries,
				liveRuns: [...liveRuns.values()],
			}
	const selected = state?.lookupCall ? active.get(state.lookupCall) : undefined
	return { ...checkpoint, active: state?.lookupCall ? (selected ? [selected] : []) : [...active.values()] }
}

function newerObservation(
	incoming: { owner: string; version: number },
	previous: { owner: string; version: number } | undefined,
) {
	if (!previous) return true
	if (incoming.owner === previous.owner) return incoming.version >= previous.version
	const born = Number(incoming.owner.split(":")[1]),
		before = Number(previous.owner.split(":")[1])
	return !(Number.isFinite(before) && born < before)
}

function remember<T>(reply: DomainReply<T>): DomainReply<T> {
	decodeGoValues(reply)
	if (reply.liveRun) rememberLiveRun(reply.liveRun)
	if (reply.conversation && (!conversation || reply.conversation.version >= conversation.version))
		conversation = reply.conversation
	if (reply.sessionSummaries && (!sessionSummaries || reply.sessionSummaries.version >= sessionSummaries.version))
		sessionSummaries = reply.sessionSummaries
	// Native source fields are positive observations. Earlier root-only replies
	// cannot erase a child identity learned by a later operation.
	if (reply.source) source = { ...reply.source, ...(source as object) }
	if (reply.definitionSources && newerObservation(reply.definitionSources, definitionSources))
		definitionSources = reply.definitionSources
	if (reply.agenda) {
		const incoming = reply.agenda as AgendaObservation
		if (newerObservation(incoming, agenda)) {
			agenda = {
				...incoming,
				automations: { ...incoming.automations, ...agenda?.automations },
				automationRecords: { ...agenda?.automationRecords, ...incoming.automationRecords },
				events: { ...incoming.events, ...agenda?.events },
				todos: { ...incoming.todos, ...agenda?.todos },
			}
		}
	}
	if (reply.media) {
		const incoming = reply.media as MediaObservation
		if (newerObservation(incoming, media))
			media = { ...incoming, directories: { ...media?.directories, ...incoming.directories } }
	}
	if (reply.chatQueue) {
		const incoming = reply.chatQueue as { owner: string; version: number }
		if (newerObservation(incoming, chatQueue)) chatQueue = incoming
	}
	if (reply.chatCompaction) {
		const incoming = reply.chatCompaction as { owner: string; version: number }
		if (newerObservation(incoming, chatCompaction)) chatCompaction = incoming
	}
	if (reply.observation) {
		const incoming = reply.observation
		if (newerObservation(incoming, observation)) observation = incoming
	}

	return reply
}

function input(request: Record<string, unknown>) {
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
			active.set(callId, input(request))
			try {
				const reply = remember(await domainTransport.async<DomainReply<T>>(input(request), signal))
				if (!reply.next) return reply
				if (reply.next.op === "publish") admission?.release()
				request = { ...reply.next, callId }
				active.set(callId, input(request))
				if (reply.delay) {
					deferred?.()
					await sleep(reply.delay, undefined, { signal })
				}
			} catch (error) {
				signal?.throwIfAborted()
				if (!(error instanceof GoTransportError && error.recoverable)) throw error
				// An async owner can mirror an accepted continuation while this
				// transport is awaiting its reply. Keep that newer native receipt.

				request = { ...snapshot(active.get(callId) ?? request), recovering: true }
				active.set(callId, input(request))
				deferred?.()
				await sleep(250, undefined, { signal })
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
