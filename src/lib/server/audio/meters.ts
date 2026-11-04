import { audioCall, audioRequest } from "./engine"

export interface AudioLevel {
	peak: number
	available: boolean
}
type Kind = "input" | "output"
type Listener = (level: AudioLevel) => void
const listeners: Record<Kind, Map<string, Map<Listener, (() => void) | undefined>>> = {
	input: new Map(),
	output: new Map(),
}
let timer: ReturnType<typeof setInterval> | undefined
let configuration = Promise.resolve()
let polling = false
let repairAfter = 0

function configure() {
	if (!listeners.input.size && !listeners.output.size && timer) {
		clearInterval(timer)
		timer = undefined
	} else if ((listeners.input.size || listeners.output.size) && !timer)
		timer = setInterval(() => {
			void publish()
		}, 50)
	configuration = configuration
		.catch(() => undefined)
		.then(async () => {
			await audioRequest("meter-users", {
				inputUsers: [...listeners.input.keys()],
				outputUsers: [...listeners.output.keys()],
			})
		})
	void configuration.catch(() => undefined)
}
async function publish() {
	if (polling || Date.now() < repairAfter) return
	polling = true
	try {
		await configuration
		const levels = await audioRequest<Record<Kind, Record<string, AudioLevel>>>("levels", { reset: true })
		for (const kind of ["input", "output"] as const) {
			for (const [user, subscribers] of listeners[kind]) {
				const level = levels[kind][user] ?? { peak: 0, available: false }
				for (const [listener, close] of subscribers) {
					try {
						listener(level)
					} catch {
						subscribers.delete(listener)
						try {
							close?.()
						} catch {
							/* Retire only this disconnected reader. */
						}
					}
				}
				if (!subscribers.size) {
					listeners[kind].delete(user)
					configure()
				}
			}
		}
	} catch {
		repairAfter = Date.now() + 1000
		for (const subscribers of [...listeners.input.values(), ...listeners.output.values()]) {
			for (const [listener] of subscribers) {
				try {
					listener({ peak: 0, available: false })
				} catch {
					/* A closing client cannot block recovery. */
				}
			}
		}
		// Reapply only desired subscriptions after worker loss; this never starts
		// recording or replays playback. The next poll can recover independently.
		configure()
	} finally {
		polling = false
	}
}
export function subscribeMeter(kind: Kind, user: string, listener: Listener, onClose?: () => void): () => void {
	let subscribers = listeners[kind].get(user)
	if (!subscribers) listeners[kind].set(user, (subscribers = new Map<Listener, (() => void) | undefined>()))
	let level: AudioLevel = { peak: 0, available: kind === "output" }
	try {
		level = audioCall<Record<Kind, Record<string, AudioLevel>>>("levels", { userId: user })[kind][user] ?? level
	} catch {
		level = { peak: 0, available: false }
	}
	try {
		listener(level)
	} catch {
		if (!subscribers.size) listeners[kind].delete(user)
		try {
			onClose?.()
		} catch {
			/* Retire only this disconnected reader. */
		}
		return () => undefined
	}
	subscribers.set(listener, onClose)
	configure()
	let subscribed = true
	return () => {
		if (!subscribed) return
		subscribed = false
		subscribers.delete(listener)
		if (!subscribers.size) listeners[kind].delete(user)
		if (!listeners.input.size && !listeners.output.size && timer) {
			clearInterval(timer)
			timer = undefined
		}
		configure()
	}
}
export function shutdownMeter(kind: Kind): void {
	const close = [...listeners[kind].values()].flatMap((subscribers) => [...subscribers.values()])
	listeners[kind].clear()
	if (!listeners.input.size && !listeners.output.size && timer) {
		clearInterval(timer)
		timer = undefined
	}
	configure()
	for (const callback of close) {
		try {
			callback?.()
		} catch {
			/* Continue closing the other readers. */
		}
	}
}
