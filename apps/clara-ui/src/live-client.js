import {
	ClaraApiError,
	ChatStreamInterruptedError,
	CHAT_STREAM_END_LINE,
	LIVE_TIMEOUT_MS,
	LIVE_PROTOCOL,
} from "./browser/index.js"
/** Tab-scoped transport. Components own logical subscriptions, never physical sockets. */
export class LiveClient {
	url
	socket = null
	timer
	watchdog
	retry = 250
	lastFrame = 0
	connectedBefore = false
	instance
	activityInstance
	cursor = 0
	sequence = 0
	status = "offline"
	activities = new Set()
	resets = new Set()
	statuses = new Set()
	levels = {
		input: new Set(),
		output: new Set(),
	}
	runs = new Map()
	constructor(url) {
		this.url = url
	}
	getStatus = () => this.status
	subscribeStatus = (listener) => {
		this.statuses.add(listener)
		return () => {
			this.statuses.delete(listener)
		}
	}
	subscribeReset = (listener) => {
		this.resets.add(listener)
		return () => {
			this.resets.delete(listener)
		}
	}
	subscribeActivity = (listener) => {
		this.activities.add(listener)
		this.ensure()
		if (this.activities.size === 1) this.sendActivity()
		return () => {
			this.activities.delete(listener)
			if (!this.activities.size) this.send({ type: "unsubscribe", id: "activity" })
			this.closeIfUnused()
		}
	}
	subscribeLevel = (channel, listener) => {
		this.levels[channel].add(listener)
		this.ensure()
		if (this.levels[channel].size === 1 && document.visibilityState !== "hidden")
			this.send({ type: "subscribe", id: channel, channel })
		return () => {
			this.levels[channel].delete(listener)
			if (!this.levels[channel].size) this.send({ type: "unsubscribe", id: channel })
			this.closeIfUnused()
		}
	}
	/** @returns {Promise<import("./browser/client.js").ChatRunStream|null>} */
	openChat = (sessionId, signal, options = {}) =>
		this.openRun(
			{
				channel: "chat",
				sessionId,
				runId: options.runId,
				after: options.afterEventIndex,
				allowRecent: options.allowRecent,
			},
			signal,
		)
	openRun(options, signal) {
		if (signal?.aborted)
			return Promise.reject(
				signal.reason instanceof Error ? signal.reason : new DOMException("Cancelled", "AbortError"),
			)
		return new Promise((resolve, reject) => {
			const id = `chat-${++this.sequence}`
			let sub
			const deadline = setTimeout(() => {
				if (!this.runs.get(id)?.ready)
					this.failRun(id, new ChatStreamInterruptedError("Live connection did not respond"))
			}, LIVE_TIMEOUT_MS)
			const abort = () => this.failRun(id, signal?.reason ?? new DOMException("Cancelled", "AbortError"))
			const body = new ReadableStream(
				{
					start: (controller) => {
						sub = {
							request: {
								type: "subscribe",
								id,
								...options,
							},
							controller,
							resolve,
							reject,
							acks: [],
							ready: false,
							cleanup: () => {
								clearTimeout(deadline)
								signal?.removeEventListener("abort", abort)
							},
						}
					},
					pull: () => {
						for (const seq of sub.acks.splice(0)) this.ack(seq)
						if (sub.resumePending && this.status === "live") this.resumePlaybook(sub)
					},
					cancel: () => this.removeRun(id),
				},
				{ highWaterMark: 128 * 1024, size: (chunk) => chunk.byteLength },
			)
			// Resolve only once metadata arrives; attach the body without allocating a separate reader.
			sub.resolve = (value) => resolve(value ? { ...value, body } : null)
			this.runs.set(id, sub)
			signal?.addEventListener("abort", abort, { once: true })
			this.ensure()
			this.send(sub.request)
		})
	}
	/** @returns {Promise<ReadableStream<Uint8Array>|null>} */
	openPlaybook = async (playbookId, runId, signal) => {
		const stream = await this.openRun({ channel: "playbook", runId, playbookId }, signal)
		return stream?.body ?? null
	}
	setStatus(status) {
		if (this.status === status) return
		this.status = status
		for (const callback of this.statuses) this.invoke(callback, undefined)
	}
	invoke(callback, value) {
		try {
			callback(value)
		} catch (error) {
			console.error("Live subscriber failed", error)
		}
	}
	send(request) {
		if (this.socket?.readyState === WebSocket.OPEN && this.status === "live")
			this.socket.send(JSON.stringify(request))
	}
	ack(seq) {
		this.send({ type: "ack", seq })
	}
	sendActivity() {
		if (this.activities.size)
			this.send({
				type: "subscribe",
				id: "activity",
				channel: "activity",
				instance: this.activityInstance,
				after: this.cursor,
			})
	}
	removeRun(id) {
		const sub = this.runs.get(id)
		if (!sub) return
		this.runs.delete(id)
		sub.cleanup()
		for (const seq of sub.acks) this.ack(seq)
		this.send({ type: "unsubscribe", id })
		this.closeIfUnused()
	}
	failRun(id, error) {
		const sub = this.runs.get(id)
		if (!sub) return
		sub.reject(error)
		sub.controller.error(error)
		this.removeRun(id)
	}
	used() {
		return Boolean(this.activities.size || this.levels.input.size || this.levels.output.size || this.runs.size)
	}
	closeIfUnused() {
		if (this.used()) return
		clearTimeout(this.timer)
		this.timer = undefined
		clearInterval(this.watchdog)
		this.socket?.close()
		this.socket = null
		this.setStatus("offline")
		this.unwatch()
	}
	watched = false
	wake = () => {
		if (!this.used()) return
		if (this.status === "live" && Date.now() - this.lastFrame > LIVE_TIMEOUT_MS) this.disconnect(this.socket)
		else if (this.status !== "live") {
			clearTimeout(this.timer)
			this.timer = undefined
			this.ensure()
		}
		if (document.visibilityState !== "hidden") {
			this.send({ type: "ping" })
			for (const channel of ["input", "output"])
				if (this.levels[channel].size) this.send({ type: "subscribe", id: channel, channel })
		} else for (const channel of ["input", "output"]) this.send({ type: "unsubscribe", id: channel })
	}
	watch() {
		if (this.watched) return
		this.watched = true
		window.addEventListener("online", this.wake)
		window.addEventListener("focus", this.wake)
		document.addEventListener("visibilitychange", this.wake)
	}
	unwatch() {
		if (!this.watched) return
		this.watched = false
		window.removeEventListener("online", this.wake)
		window.removeEventListener("focus", this.wake)
		document.removeEventListener("visibilitychange", this.wake)
	}
	ensure() {
		if (!this.used() || this.socket || this.timer) return
		this.watch()
		this.setStatus("connecting")
		this.lastFrame = Date.now()
		if (typeof WebSocket === "undefined") {
			this.setStatus("offline")
			return
		}
		let socket
		try {
			socket = new WebSocket(this.url(), LIVE_PROTOCOL)
		} catch {
			this.disconnect(null)
			return
		}
		this.socket = socket
		socket.onmessage = (event) => {
			if (this.socket !== socket) return
			this.lastFrame = Date.now()
			try {
				this.receive(JSON.parse(String(event.data)))
			} catch {
				this.disconnect(socket)
			}
		}
		socket.onclose = () => this.disconnect(socket)
		socket.onerror = () => this.disconnect(socket)
		this.watchdog = setInterval(() => {
			if (Date.now() - this.lastFrame > LIVE_TIMEOUT_MS) this.disconnect(socket)
		}, 1000)
	}
	disconnect(socket) {
		if (socket !== this.socket) return
		this.socket = null
		clearInterval(this.watchdog)
		socket?.close()
		this.setStatus("offline")
		for (const [id, sub] of this.runs) {
			if (sub.request.channel === "playbook" && sub.ready) {
				sub.resumePending = true
				sub.acks = []
			} else this.failRun(id, new ChatStreamInterruptedError("Live connection interrupted; reconnecting"))
		}
		if (!this.used()) return
		const delay = this.retry + (Math.random() * this.retry) / 4
		this.retry = Math.min(5000, this.retry * 2)
		clearTimeout(this.timer)
		this.timer = setTimeout(() => {
			this.timer = undefined
			this.ensure()
		}, delay)
	}
	resumePlaybook(sub) {
		if ((sub.controller.desiredSize ?? 0) <= 0) return
		sub.resumePending = false
		sub.controller.enqueue(new TextEncoder().encode('\n\ndata: {"type":"live-stream:reset"}\n\n'))
		this.send(sub.request)
	}
	receive(frame) {
		if (frame.type === "hello") {
			const reconnected = this.connectedBefore
			this.connectedBefore = true
			this.instance = frame.instance
			this.retry = 250
			this.setStatus("live")
			this.sendActivity()
			for (const channel of ["input", "output"])
				if (this.levels[channel].size && document.visibilityState !== "hidden")
					this.send({ type: "subscribe", id: channel, channel })
			for (const sub of this.runs.values()) {
				if (sub.resumePending) this.resumePlaybook(sub)
				else this.send(sub.request)
			}
			for (const listener of this.resets) this.invoke(listener, reconnected ? "reconnect" : "connected")
		} else if (frame.type === "reset") {
			this.activityInstance = frame.instance
			this.cursor = frame.cursor
			for (const listener of this.resets) this.invoke(listener, frame.reason)
		} else if (frame.type === "activity") {
			this.activityInstance = this.instance
			if (frame.event.seq > this.cursor) {
				this.cursor = frame.event.seq
				for (const listener of this.activities) this.invoke(listener, frame.event)
			}
			this.ack(frame.seq)
		} else if (frame.type === "level") {
			if (frame.id === "input" || frame.id === "output")
				for (const listener of this.levels[frame.id])
					this.invoke(listener, { peak: frame.peak, available: frame.available })
			this.ack(frame.seq)
		} else if (frame.type === "error") {
			if (frame.status === 409 && this.runs.get(frame.id)?.request.channel === "playbook") {
				const sub = this.runs.get(frame.id)
				sub.resumePending = true
				this.resumePlaybook(sub)
				return
			}
			if (frame.status === 409) {
				const sub = this.runs.get(frame.id)
				sub?.resolve(null)
				for (const listener of this.resets) this.invoke(listener, "invalid")
			}
			this.failRun(frame.id, new ClaraApiError(frame.error, frame.status, ""))
		} else if (frame.type === "subscribed") {
			const sub = this.runs.get(frame.id)
			if (!sub) return
			if (!frame.metadata) {
				if (sub.ready && sub.request.channel === "playbook")
					sub.controller.enqueue(
						new TextEncoder().encode(
							`data: ${JSON.stringify({ type: "error", error: "Live replay is no longer available; open the saved run" })}\n\n`,
						),
					)
				sub.resolve(null)
				sub.controller.close()
				this.removeRun(frame.id)
				return
			}
			sub.ready = true
			sub.resolve({ ...frame.metadata, requiresEndEvent: true, body: null })
		} else if (frame.type === "data" || frame.type === "end") {
			const sub = this.runs.get(frame.id)
			if (sub) {
				sub.controller.enqueue(
					new TextEncoder().encode(
						frame.type === "end"
							? sub.request.channel === "chat"
								? `${CHAT_STREAM_END_LINE}\n`
								: ""
							: frame.data,
					),
				)
				if (frame.type === "end") {
					sub.controller.close()
					this.ack(frame.seq)
					this.removeRun(frame.id)
				} else if ((sub.controller.desiredSize ?? 0) > 0) this.ack(frame.seq)
				else sub.acks.push(frame.seq)
			} else this.ack(frame.seq)
		}
	}
}
export const live = new LiveClient(() => {
	const url = new URL("/api/live/ws", location.href)
	url.protocol = url.protocol === "https:" ? "wss:" : "ws:"
	return url.href
})
