import { playbookRunVisibleToUser } from "$lib/server/playbooks/access"
import { getLiveRunStream } from "$lib/server/playbooks/live-run-streams"
import { getAppHandle } from "$lib/server/core/app-store"
import { WebSocket } from "ws"
import {
	encodeChatStreamEvent,
	LIVE_CHUNK_CHARS,
	LIVE_HEARTBEAT_MS,
	LIVE_TIMEOUT_MS,
	LIVE_WINDOW_BYTES,
	type LiveFrame,
	type LiveRequest,
	type LiveChannel,
} from "@clara/shared"
import {
	activityReplayState,
	activityVisibleToUser,
	recentActivity,
	subscribeActivity,
} from "$lib/server/observability/activity"
import {
	cleanupRecentChatRuns,
	getChatRun,
	getActiveOrRecentChatRun,
	subscribeChatRun,
	type ChatRun,
} from "$lib/server/chat/run-state"
import { getChatSession, chatSessionIsLocked } from "$lib/server/chat/sessions"
import { runWithUserContext } from "$lib/server/core/users"
import { subscribeInputMeter } from "$lib/server/integrations/input-meter"
import { subscribePlaybackMeter } from "$lib/server/integrations/playback-meter"

interface Subscription {
	id: string
	channel: LiveChannel
	after: number
	unsubscribe: () => void
	playbook?: NonNullable<ReturnType<typeof getLiveRunStream>>
	tokenSnapshot?: string
	run?: ChatRun
	data?: string
	level?: { peak: number; available: boolean }
}

/** Pull replay from the existing ledgers; the transport never stores another event history. */
export function openLiveSocket(socket: WebSocket, userId: string): void {
	const subscriptions = new Map<string, Subscription>()
	const outstanding = new Map<number, { bytes: number; at: number }>()
	let nextChannel = 0
	let nextSeq = 1,
		pendingBytes = 0,
		pumping = false,
		lastPong = Date.now()
	const send = (frame: LiveFrame, tracked = false): boolean => {
		if (socket.readyState !== WebSocket.OPEN) return false
		const wire = JSON.stringify(frame),
			bytes = Buffer.byteLength(wire)
		if (tracked) {
			outstanding.set((frame as { seq: number }).seq, { bytes, at: Date.now() })
			pendingBytes += bytes
		}
		socket.send(wire, (error) => {
			if (error) socket.terminate()
		})
		return true
	}
	const remove = (id: string) => {
		const sub = subscriptions.get(id)
		subscriptions.delete(id)
		sub?.unsubscribe()
	}
	const error = (id: string, status: number, message: string) => {
		remove(id)
		send({ type: "error", id, status, error: message })
	}
	const room = () => pendingBytes < LIVE_WINDOW_BYTES && socket.bufferedAmount < LIVE_WINDOW_BYTES
	const pump = () => {
		if (pumping || socket.readyState !== WebSocket.OPEN) return
		pumping = true
		try {
			// Each pass serves every channel once, so a long replay cannot monopolize audio or activity.
			let advanced = true
			while (room() && advanced) {
				advanced = false
				const channels = [...subscriptions.values()]
				for (let remaining = channels.length; remaining > 0; remaining--) {
					if (!room()) break
					const sub = channels[nextChannel % channels.length]
					nextChannel = (nextChannel + 1) % channels.length
					if (sub.channel === "activity") {
						const state = activityReplayState()
						if (sub.after < state.first - 1 && sub.after > 0) {
							send({
								type: "reset",
								id: sub.id,
								instance: state.instance,
								cursor: state.last,
								reason: "expired",
							})
							sub.after = state.last
						}
						const event = recentActivity(sub.after).find((event) => activityVisibleToUser(event, userId))
						if (event) {
							sub.after = event.seq
							send({ type: "activity", id: sub.id, seq: nextSeq++, event }, true)
							advanced = true
						} else sub.after = state.last
					} else if (sub.playbook) {
						const entry = sub.playbook
						if (sub.after < entry.dropped - 1) {
							error(sub.id, 409, "Playbook replay is unavailable; reload saved run state")
							continue
						}
						if (!sub.data) {
							const line = entry.events[sub.after + 1 - entry.dropped]
							if (line) {
								sub.data = line
								sub.after++
							} else {
								const snapshot = [...entry.tokenBuffers.values()].join("\n")
								if (snapshot && snapshot !== sub.tokenSnapshot) {
									sub.tokenSnapshot = snapshot
									sub.data = `data: ${JSON.stringify({ type: "node:token", id: "live", text: snapshot, replace: true })}\n\n`
								} else if (entry.status !== "running") {
									send({ type: "end", id: sub.id, seq: nextSeq++ }, true)
									remove(sub.id)
									advanced = true
									continue
								}
							}
						}
						if (sub.data) {
							let end = Math.min(LIVE_CHUNK_CHARS, sub.data.length)
							if (end < sub.data.length && /[\uD800-\uDBFF]/.test(sub.data[end - 1])) end--
							const data = sub.data.slice(0, end)
							sub.data = sub.data.slice(end)
							send({ type: "data", id: sub.id, seq: nextSeq++, data }, true)
							advanced = true
						}
					} else if (sub.run) {
						if (!sub.data) {
							const event = sub.run.streamEvents[sub.after + 1]
							if (event) {
								sub.data = encodeChatStreamEvent(event, sub.after + 1) + "\n"
								sub.after++
							} else if (sub.run.status !== "running") {
								send({ type: "end", id: sub.id, seq: nextSeq++ }, true)
								remove(sub.id)
								advanced = true
								continue
							}
						}
						if (sub.data) {
							let end = Math.min(LIVE_CHUNK_CHARS, sub.data.length)
							// Keep UTF-16 pairs together before the client re-encodes the NDJSON bytes.
							if (end < sub.data.length && /[\uD800-\uDBFF]/.test(sub.data[end - 1])) end--
							const data = sub.data.slice(0, end)
							sub.data = sub.data.slice(end)
							send({ type: "data", id: sub.id, seq: nextSeq++, data }, true)
							advanced = true
						}
					} else if (sub.level) {
						const level = sub.level
						sub.level = undefined
						send({ type: "level", id: sub.id, seq: nextSeq++, ...level }, true)
						advanced = true
					}
				}
			}
		} finally {
			pumping = false
		}
	}
	const subscribe = (request: Extract<LiveRequest, { type: "subscribe" }>) => {
		remove(request.id)
		const sub: Subscription = {
			id: request.id,
			channel: request.channel,
			after: request.after ?? (request.channel === "chat" ? -1 : 0),
			unsubscribe: () => {
				/* Not attached yet. */
			},
		}
		subscriptions.set(sub.id, sub)
		if (sub.channel === "activity") {
			const state = activityReplayState()
			const reason =
				request.instance && request.instance !== state.instance
					? "restart"
					: sub.after > state.last
						? "invalid"
						: sub.after > 0 && sub.after < state.first - 1
							? "expired"
							: null
			if (reason) {
				sub.after = state.last
				send({ type: "reset", id: sub.id, instance: state.instance, cursor: state.last, reason })
			}
			sub.unsubscribe = subscribeActivity(pump)
		} else if (sub.channel === "chat") {
			if (!request.sessionId) return error(sub.id, 400, "A chat session is required")
			const session = getChatSession(request.sessionId)
			if (!session) return error(sub.id, 404, "Conversation not found")
			if (chatSessionIsLocked(request.sessionId)) return error(sub.id, 423, "Conversation is locked")
			cleanupRecentChatRuns()
			const run =
				getChatRun(request.runId ?? null, request.sessionId) ??
				(!request.runId && request.allowRecent ? getActiveOrRecentChatRun(request.sessionId) : null)
			if (run?.sessionId !== request.sessionId) {
				send({ type: "subscribed", id: sub.id, metadata: null })
				remove(sub.id)
				return
			}
			if (sub.after >= run.streamEvents.length && sub.after !== -1)
				return error(sub.id, 409, "Reply replay position is unavailable; reload saved history")
			sub.run = run
			send({
				type: "subscribed",
				id: sub.id,
				metadata: {
					runId: run.id,
					assistantMessageId: run.assistantMessageId,
					originalAssistantMessageId: run.rootAssistantMessageId,
				},
			})
			sub.unsubscribe = subscribeChatRun(run, pump, run.streamEvents.length - 1)
		} else if (sub.channel === "playbook") {
			const runId = request.runId
			const entry = runId ? getLiveRunStream(runId) : undefined
			const record = runId ? getAppHandle().getPlaybookRun(runId) : null
			if (!record || record.playbookId !== request.playbookId || !playbookRunVisibleToUser(record, userId))
				return error(sub.id, 404, "Playbook run not found")
			if (!entry) {
				send({ type: "subscribed", id: sub.id, metadata: null })
				remove(sub.id)
				return
			}
			sub.playbook = entry
			sub.after = entry.dropped - 1
			send({
				type: "subscribed",
				id: sub.id,
				metadata: { runId: runId!, assistantMessageId: null, originalAssistantMessageId: null },
			})
			if (entry.dropped)
				sub.data = `data: ${JSON.stringify({ type: "live-stream:truncated", dropped: entry.dropped })}\n\n`
			entry.listeners.add(pump)
			sub.unsubscribe = () => entry.listeners.delete(pump)
		} else {
			const monitor = sub.channel === "input" ? subscribeInputMeter : subscribePlaybackMeter
			sub.unsubscribe = monitor(
				userId,
				(level) => {
					sub.level = level
					pump()
				},
				() => remove(sub.id),
			)
		}
		pump()
	}
	const heartbeat = setInterval(() => {
		const oldest = outstanding.values().next().value
		if (Date.now() - lastPong > LIVE_TIMEOUT_MS || (oldest && Date.now() - oldest.at > LIVE_TIMEOUT_MS)) {
			socket.terminate()
			return
		}
		socket.ping()
		send({ type: "heartbeat" })
		pump()
	}, LIVE_HEARTBEAT_MS)
	heartbeat.unref()
	send({ type: "hello", instance: activityReplayState().instance })
	socket.on("pong", () => {
		lastPong = Date.now()
	})
	socket.on("message", (data, binary) =>
		runWithUserContext(userId, () => {
			try {
				if (binary) throw new Error("Expected JSON")
				const request = JSON.parse(
					(Array.isArray(data)
						? Buffer.concat(data)
						: data instanceof ArrayBuffer
							? Buffer.from(data)
							: data
					).toString("utf8"),
				) as LiveRequest
				if (request.type === "ack") {
					if (!Number.isSafeInteger(request.seq)) throw new Error("Invalid acknowledgement")
					const sent = outstanding.get(request.seq)
					if (sent) {
						pendingBytes -= sent.bytes
						outstanding.delete(request.seq)
					}
					pump()
				} else if (request.type === "ping") {
					send({ type: "heartbeat" })
				} else {
					if (!("id" in request) || typeof request.id !== "string" || !request.id || request.id.length > 128)
						throw new Error("Invalid subscription")
					if (request.type === "unsubscribe") remove(request.id)
					else if (request.type === "subscribe") {
						if (
							!["activity", "chat", "playbook", "input", "output"].includes(request.channel) ||
							(request.after !== undefined &&
								(!Number.isSafeInteger(request.after) || request.after < -1)) ||
							(request.instance !== undefined && typeof request.instance !== "string") ||
							(request.sessionId !== undefined && typeof request.sessionId !== "string") ||
							(request.playbookId !== undefined && typeof request.playbookId !== "string") ||
							(request.runId != null && typeof request.runId !== "string")
						)
							throw new Error("Invalid subscription")
						if (!subscriptions.has(request.id) && subscriptions.size >= 64)
							return error(request.id, 429, "Too many live subscriptions")
						subscribe(request)
					} else throw new Error("Unknown request")
				}
			} catch {
				socket.close(1008, "Invalid live request")
			}
		}),
	)
	const dispose = () => {
		clearInterval(heartbeat)
		for (const id of subscriptions.keys()) remove(id)
		outstanding.clear()
	}
	socket.on("close", dispose)
	socket.on("error", () => socket.terminate())
}
