import { execFile, spawn, type ChildProcessWithoutNullStreams } from "node:child_process"
import { promisify } from "node:util"

const exec = promisify(execFile)
export interface PlaybackLevel {
	peak: number
	available: boolean
}
type Listener = (level: PlaybackLevel) => void
interface Monitor {
	userId: string
	source: string
	child: ChildProcessWithoutNullStreams
	peak: number
	updated: number
}
interface SinkInput {
	index: number
	sink: number
	properties?: Record<string, string>
}

const listeners = new Map<string, Set<Listener>>()
const disconnects = new Map<Listener, () => void>()
const monitors = new Map<number, Monitor>()
let observer: ChildProcessWithoutNullStreams | null = null
let timer: ReturnType<typeof setInterval> | null = null
let refresh: ReturnType<typeof setTimeout> | null = null
let retry: ReturnType<typeof setInterval> | null = null
let scanning = false
let rescan = false
let revision = 0
let available = true

/** Peak of float32 PCM; incomplete samples are retained by the stream reader. */
export function pcmPeak(bytes: Buffer): number {
	let peak = 0
	for (let offset = 0; offset + 4 <= bytes.length; offset += 4) {
		const sample = Math.abs(bytes.readFloatLE(offset))
		if (Number.isFinite(sample)) peak = Math.max(peak, sample)
	}
	return Math.min(1, peak)
}

function terminate(child: ChildProcessWithoutNullStreams): void {
	child.kill("SIGTERM")
	const timeout = setTimeout(() => child.kill("SIGKILL"), 1000)
	timeout.unref()
	child.once("close", () => clearTimeout(timeout))
}

function publish(): void {
	const now = Date.now()
	for (const [userId, subscribers] of listeners) {
		let peak = 0
		for (const monitor of monitors.values()) {
			if (monitor.userId === userId && now - monitor.updated < 200) peak = Math.max(peak, monitor.peak)
		}
		for (const listener of subscribers) listener({ peak, available })
	}
	for (const monitor of monitors.values()) monitor.peak = 0
}

function scheduleScan(): void {
	if (!timer || refresh) return
	refresh = setTimeout(() => {
		refresh = null
		void scan()
	}, 25)
}

function watchStreams(): void {
	if (observer || !timer) return
	const child = spawn("pactl", ["subscribe"], { stdio: "pipe" })
	observer = child
	child.stdout.on("data", (chunk: Buffer) => {
		if (/on (?:sink-input|sink) #/.test(chunk.toString())) scheduleScan()
	})
	child.stderr.resume()
	const release = () => {
		if (observer === child) observer = null
	}
	child.once("error", release)
	child.once("close", release)
}

async function scan(): Promise<void> {
	if (!timer) return
	if (scanning) {
		rescan = true
		return
	}
	scanning = true
	const version = revision
	try {
		watchStreams()
		const [inputs, sinks] = await Promise.all([
			exec("pactl", ["--format=json", "list", "sink-inputs"], { timeout: 3000, maxBuffer: 1024 * 1024 }),
			exec("pactl", ["--format=json", "list", "sinks"], { timeout: 3000, maxBuffer: 1024 * 1024 }),
		])
		if (version !== revision || !timer) return
		const sources = new Map(
			(
				JSON.parse(sinks.stdout) as {
					index: number
					name: string
					monitor_source?: string | number
					monitor_source_name?: string
				}[]
			).map((sink) => [
				sink.index,
				sink.monitor_source_name ?? String(sink.monitor_source ?? `${sink.name}.monitor`),
			]),
		)
		const wanted = new Set<number>()
		for (const input of JSON.parse(inputs.stdout) as SinkInput[]) {
			const props = input.properties ?? {}
			const userId = props["clara.user.id"]
			const source = sources.get(input.sink)
			if (
				props["application.name"] !== "Clara" ||
				!userId ||
				!listeners.has(userId) ||
				!source ||
				!["Clara speech", "Clara breathing"].includes(props["media.name"])
			)
				continue
			wanted.add(input.index)
			const existing = monitors.get(input.index)
			if (existing?.source === source && existing.userId === userId) continue
			if (existing) terminate(existing.child)
			const child = spawn(
				"parec",
				[
					`--monitor-stream=${input.index}`,
					`--device=${source}`,
					"--raw",
					"--format=float32le",
					"--rate=24000",
					"--channels=2",
					"--latency-msec=30",
					"--process-time-msec=15",
					"--client-name=Clara playback meter",
				],
				{ stdio: "pipe" },
			)
			const monitor: Monitor = { userId, source, child, peak: 0, updated: 0 }
			monitors.set(input.index, monitor)
			let tail = Buffer.alloc(0)
			child.stdout.on("data", (chunk: Buffer) => {
				const bytes = tail.length ? Buffer.concat([tail, chunk]) : chunk
				const end = bytes.length - (bytes.length % 4)
				monitor.peak = Math.max(monitor.peak, pcmPeak(bytes.subarray(0, end)))
				monitor.updated = Date.now()
				tail = Buffer.from(bytes.subarray(end))
			})
			child.stderr.resume()
			const release = () => {
				if (monitors.get(input.index) === monitor) monitors.delete(input.index)
			}
			child.once("error", release)
			child.once("close", release)
		}
		for (const [id, monitor] of monitors) {
			if (wanted.has(id)) continue
			monitors.delete(id)
			terminate(monitor.child)
		}
		available = true
	} catch {
		if (version !== revision) return
		available = false
		for (const monitor of monitors.values()) terminate(monitor.child)
		monitors.clear()
	} finally {
		scanning = false
		publish()
		if (rescan) {
			rescan = false
			scheduleScan()
		}
	}
}

/** Only numeric levels leave the host. Readers exist only while a visible client subscribes. */
export function subscribePlaybackMeter(userId: string, listener: Listener, onClose?: () => void): () => void {
	let subscribers = listeners.get(userId)
	if (!subscribers) listeners.set(userId, (subscribers = new Set()))
	subscribers.add(listener)
	if (onClose) disconnects.set(listener, onClose)
	listener({ peak: 0, available })
	if (!timer) {
		revision++
		timer = setInterval(publish, 50)
		retry = setInterval(() => void scan(), 1000)
		void scan()
	} else scheduleScan()
	return () => {
		disconnects.delete(listener)
		subscribers.delete(listener)
		if (!subscribers.size) listeners.delete(userId)
		if (!listeners.size && timer) shutdownPlaybackMeter()
		else scheduleScan()
	}
}

export function shutdownPlaybackMeter(): void {
	const closeClients = [...disconnects.values()]
	disconnects.clear()
	revision++
	if (timer) clearInterval(timer)
	if (retry) clearInterval(retry)
	if (refresh) clearTimeout(refresh)
	timer = retry = refresh = null
	if (observer) terminate(observer)
	observer = null
	for (const monitor of monitors.values()) terminate(monitor.child)
	monitors.clear()
	listeners.clear()
	for (const close of closeClients) close()
}
