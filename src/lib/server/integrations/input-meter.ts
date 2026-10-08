export interface InputLevel {
	peak: number
	available: boolean
}
type Listener = (level: InputLevel) => void
interface Capture {
	userId: string
	peak: number
	updated: number
}
const captures = new Set<Capture>()
const listeners = new Map<string, Set<Listener>>()
const disconnects = new Map<Listener, () => void>()
let timer: ReturnType<typeof setInterval> | null = null

function levelFor(userId: string): InputLevel {
	let peak = 0
	let available = false
	for (const capture of captures) {
		if (capture.userId !== userId) continue
		available = true
		if (Date.now() - capture.updated < 200) peak = Math.max(peak, capture.peak)
	}
	return { peak, available }
}

function publish(): void {
	for (const [userId, subscribers] of listeners) {
		const level = levelFor(userId)
		for (const listener of subscribers) listener(level)
	}
	for (const capture of captures) capture.peak = 0
}

/** Tap existing mono s16le capture. This never starts a microphone or retains audio. */
export function openInputMeter(userId: string): { write: (bytes: Buffer) => void; close: () => void } {
	const capture: Capture = { userId, peak: 0, updated: 0 }
	captures.add(capture)
	publish()
	let tail: number | null = null
	return {
		write(bytes) {
			if (!captures.has(capture) || !bytes.length) return
			if (!listeners.has(userId)) capture.peak = 0
			let offset = 0
			if (tail !== null) {
				const value = tail | (bytes[0] << 8)
				capture.peak = Math.max(capture.peak, Math.abs(value >= 32768 ? value - 65536 : value) / 32768)
				offset = 1
			}
			for (; offset + 1 < bytes.length; offset += 2)
				capture.peak = Math.max(capture.peak, Math.abs(bytes.readInt16LE(offset)) / 32768)
			tail = offset < bytes.length ? bytes[offset] : null
			capture.updated = Date.now()
		},
		close() {
			if (!captures.delete(capture)) return
			tail = null
			publish()
		},
	}
}

export function subscribeInputMeter(userId: string, listener: Listener, onClose?: () => void): () => void {
	let subscribers = listeners.get(userId)
	if (!subscribers) listeners.set(userId, (subscribers = new Set()))
	subscribers.add(listener)
	if (onClose) disconnects.set(listener, onClose)
	listener(levelFor(userId))
	timer ??= setInterval(publish, 50)
	let subscribed = true
	return () => {
		if (!subscribed) return
		subscribed = false
		disconnects.delete(listener)
		subscribers.delete(listener)
		if (!subscribers.size) listeners.delete(userId)
		if (!listeners.size && timer) {
			clearInterval(timer)
			timer = null
		}
	}
}

export function shutdownInputMeter(): void {
	const closeClients = [...disconnects.values()]
	disconnects.clear()
	if (timer) clearInterval(timer)
	timer = null
	listeners.clear()
	captures.clear()
	for (const close of closeClients) close()
}
