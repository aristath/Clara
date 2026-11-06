import {
	ClaraApiError,
	ChatStreamInterruptedError,
	CHAT_STREAM_END_LINE,
	LIVE_TIMEOUT_MS,
	LIVE_PROTOCOL,
	type ActivityEnvelope,
	type ChatRunStream,
	type LiveFrame,
	type LiveRequest,
} from "@clara/shared"

export type LiveStatus = "connecting" | "live" | "offline"
type Listener<T> = (value: T) => void
interface RunSubscription {
	request: Extract<LiveRequest, { type: "subscribe" }>
	controller: ReadableStreamDefaultController<Uint8Array>
	resolve: (value: ChatRunStream | null) => void
	reject: (error: unknown) => void
	cleanup: () => void
	acks: number[]
	resumePending?: boolean
	ready: boolean
}

/** Tab-scoped transport. Components own logical subscriptions, never physical sockets. */
export class LiveClient {
	private socket: WebSocket | null = null
	private timer: ReturnType<typeof setTimeout> | undefined
	private watchdog: ReturnType<typeof setInterval> | undefined
	private retry = 250
	private lastFrame = 0
	private connectedBefore = false
	private instance: string | undefined
	private activityInstance: string | undefined
	private cursor = 0
	private sequence = 0
	private status: LiveStatus = "offline"
	private activities = new Set<Listener<ActivityEnvelope>>()
	private resets = new Set<Listener<string>>()
	private statuses = new Set<() => void>()
	private levels = {
		input: new Set<Listener<{ peak: number; available: boolean }>>(),
		output: new Set<Listener<{ peak: number; available: boolean }>>(),
	}
	private runs = new Map<string, RunSubscription>()
	constructor(private url: () => string) {}
	getStatus = () => this.status
	subscribeStatus = (listener: () => void) => {
		this.statuses.add(listener)
		return () => {
			this.statuses.delete(listener)
		}
	}
	subscribeReset = (listener: Listener<string>) => {
		this.resets.add(listener)
		return () => {
			this.resets.delete(listener)
		}
	}
	subscribeActivity = (listener: Listener<ActivityEnvelope>) => {
		this.activities.add(listener)
		this.ensure()
		if (this.activities.size === 1) this.sendActivity()
		return () => {
			this.activities.delete(listener)
			if (!this.activities.size) this.send({ type: "unsubscribe", id: "activity" })
			this.closeIfUnused()
		}
	}
	subscribeLevel = (channel: "input" | "output", listener: Listener<{ peak: number; available: boolean }>) => {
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
	openChat = (
		sessionId: string,
		signal?: AbortSignal,
		options: { runId?: string | null; afterEventIndex?: number; allowRecent?: boolean } = {},
	) =>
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
	private openRun(
		options: Omit<Extract<LiveRequest, { type: "subscribe" }>, "type" | "id">,
		signal?: AbortSignal,
	): Promise<ChatRunStream | null> {
		if (signal?.aborted)
			return Promise.reject(
				signal.reason instanceof Error ? signal.reason : new DOMException("Cancelled", "AbortError"),
			)
		return new Promise((resolve, reject) => {
			const id = `chat-${++this.sequence}`
			let sub: RunSubscription
			const deadline = setTimeout(() => {
				if (!this.runs.get(id)?.ready)
					this.failRun(id, new ChatStreamInterruptedError("Live connection did not respond"))
			}, LIVE_TIMEOUT_MS)
			const abort = () => this.failRun(id, signal?.reason ?? new DOMException("Cancelled", "AbortError"))
			const body = new ReadableStream<Uint8Array>(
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
			sub!.resolve = (value) => resolve(value ? { ...value, body } : null)
			this.runs.set(id, sub!)
			signal?.addEventListener("abort", abort, { once: true })
			this.ensure()
			this.send(sub!.request)
		})
	}
	openPlaybook = async (playbookId: string, runId: string, signal?: AbortSignal) => {
		const stream = await this.openRun({ channel: "playbook", runId, playbookId }, signal)
		return stream?.body ?? null
	}
	private setStatus(status: LiveStatus) {
		if (this.status === status) return
		this.status = status
		for (const callback of this.statuses) this.invoke(callback, undefined)
	}
	private invoke<T>(callback: Listener<T>, value: T) {
		try {
			callback(value)
		} catch (error) {
			console.error("Live subscriber failed", error)
		}
	}
	private send(request: LiveRequest) {
		if (this.socket?.readyState === WebSocket.OPEN && this.status === "live")
			this.socket.send(JSON.stringify(request))
	}
	private ack(seq: number) {
		this.send({ type: "ack", seq })
	}
	private sendActivity() {
		if (this.activities.size)
			this.send({
				type: "subscribe",
				id: "activity",
				channel: "activity",
				instance: this.activityInstance,
				after: this.cursor,
			})
	}
	private removeRun(id: string) {
		const sub = this.runs.get(id)
		if (!sub) return
		this.runs.delete(id)
		sub.cleanup()
		for (const seq of sub.acks) this.ack(seq)
		this.send({ type: "unsubscribe", id })
		this.closeIfUnused()
	}
	private failRun(id: string, error: unknown) {
		const sub = this.runs.get(id)
		if (!sub) return
		sub.reject(error)
		sub.controller.error(error)
		this.removeRun(id)
	}
	private used() {
		return Boolean(this.activities.size || this.levels.input.size || this.levels.output.size || this.runs.size)
	}
	private closeIfUnused() {
		if (this.used()) return
		clearTimeout(this.timer)
		this.timer = undefined
		clearInterval(this.watchdog)
		this.socket?.close()
		this.socket = null
		this.setStatus("offline")
		this.unwatch()
	}
	private watched = false
	private wake = () => {
		if (!this.used()) return
		if (this.status === "live" && Date.now() - this.lastFrame > LIVE_TIMEOUT_MS) this.disconnect(this.socket)
		else if (this.status !== "live") {
			clearTimeout(this.timer)
			this.timer = undefined
			this.ensure()
		}
		if (document.visibilityState !== "hidden") {
			this.send({ type: "ping" })
			for (const channel of ["input", "output"] as const)
				if (this.levels[channel].size) this.send({ type: "subscribe", id: channel, channel })
		} else for (const channel of ["input", "output"] as const) this.send({ type: "unsubscribe", id: channel })
	}
	private watch() {
		if (this.watched) return
		this.watched = true
		window.addEventListener("online", this.wake)
		window.addEventListener("focus", this.wake)
		document.addEventListener("visibilitychange", this.wake)
	}
	private unwatch() {
		if (!this.watched) return
		this.watched = false
		window.removeEventListener("online", this.wake)
		window.removeEventListener("focus", this.wake)
		document.removeEventListener("visibilitychange", this.wake)
	}
	private ensure() {
		if (!this.used() || this.socket || this.timer) return
		this.watch()
		this.setStatus("connecting")
		this.lastFrame = Date.now()
		if (typeof WebSocket === "undefined") {
			this.setStatus("offline")
			return
		}
		let socket: WebSocket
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
				this.receive(JSON.parse(String(event.data)) as LiveFrame)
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
	private disconnect(socket: WebSocket | null) {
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
	private resumePlaybook(sub: RunSubscription) {
		if ((sub.controller.desiredSize ?? 0) <= 0) return
		sub.resumePending = false
		sub.controller.enqueue(new TextEncoder().encode('\n\ndata: {"type":"live-stream:reset"}\n\n'))
		this.send(sub.request)
	}
	private receive(frame: LiveFrame) {
		if (frame.type === "hello") {
			const reconnected = this.connectedBefore
			this.connectedBefore = true
			this.instance = frame.instance
			this.retry = 250
			this.setStatus("live")
			this.sendActivity()
			for (const channel of ["input", "output"] as const)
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
				const sub = this.runs.get(frame.id)!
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
			sub.resolve({ ...frame.metadata, requiresEndEvent: true, body: null! })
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
let baseUrl = ""
export const live = new LiveClient(() => {
	const url = new URL(`${baseUrl}/api/live/ws`, location.href)
	url.protocol = url.protocol === "https:" ? "wss:" : "ws:"
	return url.href
})
export function configureLiveClient(url: string) {
	baseUrl = url
}
