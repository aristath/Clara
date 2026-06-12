export interface LoopGuardConfig {
	windowBytes: number
	repeats: number
	checkIntervalMs: number
}

export interface LoopDetection {
	period: number
	repeats: number
	snippet: string
}

export class LLMOutputLoopError extends Error {
	readonly detection: LoopDetection

	constructor(detection: LoopDetection) {
		super(
			`LLM output loop detected: exact block repeated ${detection.repeats} times (${detection.period} byte period)`,
		)
		this.name = "LLMOutputLoopError"
		this.detection = detection
	}
}

const DEFAULT_CONFIG: LoopGuardConfig = {
	windowBytes: envInt("CLARA_LOOP_GUARD_WINDOW_BYTES", 256 * 1024),
	repeats: envInt("CLARA_LOOP_GUARD_REPEATS", 30),
	checkIntervalMs: envInt("CLARA_LOOP_GUARD_CHECK_INTERVAL_MS", 5000),
}

function envInt(name: string, fallback: number): number {
	const raw = process.env[name]
	if (!raw) return fallback
	const parsed = Number.parseInt(raw, 10)
	return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback
}

export function createLLMOutputLoopGuard(
	config: Partial<LoopGuardConfig> | false | undefined,
): LLMOutputLoopGuard | null {
	if (config === false || process.env.CLARA_LOOP_GUARD === "off") return null
	return new LLMOutputLoopGuard({ ...DEFAULT_CONFIG, ...config })
}

export class LLMOutputLoopGuard {
	private readonly detector: ExactRepeatDetector
	private readonly config: LoopGuardConfig
	private nextScanAt: number | null = null

	constructor(config: LoopGuardConfig) {
		this.config = {
			windowBytes: Math.max(1, Math.floor(config.windowBytes)),
			repeats: Math.max(2, Math.floor(config.repeats)),
			checkIntervalMs: Math.max(0, Math.floor(config.checkIntervalMs)),
		}
		this.detector = new ExactRepeatDetector(this.config.windowBytes, this.config.repeats)
	}

	get checkIntervalMs(): number {
		return this.config.checkIntervalMs
	}

	append(text: string | undefined | null) {
		if (!text) return
		this.detector.append(Buffer.from(text))
	}

	scan(): LoopDetection | null {
		const period = this.detector.scan()
		if (period === 0) return null
		return {
			period,
			repeats: this.config.repeats,
			snippet: this.detector.snippet(period, 160).toString("utf-8"),
		}
	}

	loopExtent(period: number): number {
		return this.detector.loopExtent(period)
	}

	observe(text: string | undefined | null, now = Date.now()): LoopDetection | null {
		if (!text) return null
		this.append(text)
		if (!this.shouldScan(now)) return null
		this.nextScanAt = now + this.config.checkIntervalMs
		return this.scan()
	}

	assertSafe(text: string | undefined | null, now = Date.now()) {
		const detection = this.observe(text, now)
		if (detection) throw new LLMOutputLoopError(detection)
	}

	private shouldScan(now: number): boolean {
		if (this.config.checkIntervalMs === 0) return true
		if (this.nextScanAt === null) {
			this.nextScanAt = now + this.config.checkIntervalMs
			return false
		}
		return now >= this.nextScanAt
	}
}

class ExactRepeatDetector {
	private buffer = Buffer.alloc(0)

	constructor(
		private readonly maxBytes: number,
		private readonly repeats: number,
	) {}

	append(bytes: Buffer) {
		if (bytes.length === 0) return
		if (bytes.length >= this.maxBytes) {
			this.buffer = Buffer.from(bytes.subarray(bytes.length - this.maxBytes))
			return
		}
		if (this.buffer.length + bytes.length <= this.maxBytes) {
			this.buffer = Buffer.concat([this.buffer, bytes])
			return
		}
		const excess = this.buffer.length + bytes.length - this.maxBytes
		this.buffer = Buffer.concat([this.buffer.subarray(excess), bytes])
	}

	scan(): number {
		const n = this.buffer.length
		const k = this.repeats
		if (n < k) return 0

		const reversed = Buffer.allocUnsafe(n)
		for (let i = 0; i < n; i++) reversed[i] = this.buffer[n - 1 - i]
		const z = zFunction(reversed)
		const maxPeriod = Math.floor(n / k)
		const needed = k - 1
		for (let period = 1; period <= maxPeriod; period++) {
			if (z[period] >= needed * period) return period
		}
		return 0
	}

	loopExtent(period: number): number {
		if (period <= 0 || this.buffer.length < period) return 0
		const n = this.buffer.length
		const unit = this.buffer.subarray(n - period)
		let count = 0
		for (; (count + 1) * period <= n; count++) {
			const start = n - (count + 1) * period
			let match = true
			for (let i = 0; i < period; i++) {
				if (this.buffer[start + i] !== unit[i]) {
					match = false
					break
				}
			}
			if (!match) break
		}
		return count
	}

	snippet(period: number, maxBytes: number): Buffer {
		const n = this.buffer.length
		if (period <= 0 || period > n) return Buffer.alloc(0)
		const start = n - period
		const end = maxBytes > 0 && period > maxBytes ? start + maxBytes : n
		return Buffer.from(this.buffer.subarray(start, end))
	}
}

function zFunction(input: Buffer): number[] {
	const n = input.length
	const z = new Array<number>(n).fill(0)
	if (n === 0) return z
	z[0] = n
	let left = 0
	let right = 0
	for (let i = 1; i < n; i++) {
		if (i < right) z[i] = Math.min(z[i - left], right - i)
		while (i + z[i] < n && input[z[i]] === input[i + z[i]]) z[i]++
		if (i + z[i] > right) {
			left = i
			right = i + z[i]
		}
	}
	return z
}
