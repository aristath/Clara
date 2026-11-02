import { responseCall } from "./response-engine.ts"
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

export function loopGuardConfig(config: Partial<LoopGuardConfig> | undefined): LoopGuardConfig {
	return responseCall("guard-config", [config])
}
export function createLLMOutputLoopGuard(
	config: Partial<LoopGuardConfig> | false | undefined,
): LLMOutputLoopGuard | null {
	return config === false ? null : new LLMOutputLoopGuard(config)
}
/** Raw retained bytes stay with the request; detection and scheduling decisions belong to Go. */
export class LLMOutputLoopGuard {
	private buffer = Buffer.alloc(0)
	private next: number | null = null
	private readonly config: LoopGuardConfig
	constructor(config?: Partial<LoopGuardConfig>) {
		this.config = loopGuardConfig(config)
	}
	get checkIntervalMs(): number {
		return this.config.checkIntervalMs
	}
	append(text: string | undefined | null): void {
		if (!text) return
		const bytes = Buffer.from(text),
			max = this.config.windowBytes
		if (bytes.length >= max) this.buffer = Buffer.from(bytes.subarray(bytes.length - max))
		else
			this.buffer = Buffer.concat([
				this.buffer.subarray(Math.max(0, this.buffer.length + bytes.length - max)),
				bytes,
			])
	}
	feed(delta: unknown): void {
		const raw = delta as
			| {
					content?: unknown
					reasoning?: unknown
					reasoning_content?: unknown
					thinking?: unknown
					tool_calls?: unknown
			  }
			| undefined
			| null
		for (const part of responseCall<string[]>("guard-text", [
			{
				content: raw?.content,
				reasoning: raw?.reasoning,
				reasoning_content: raw?.reasoning_content,
				thinking: raw?.thinking,
				tool_calls: raw?.tool_calls,
			},
		]))
			this.append(part)
	}
	scan(windowBytes?: number): LoopDetection | null {
		const bytes = windowBytes === undefined ? this.buffer : this.buffer.subarray(-windowBytes)
		return responseCall("guard-scan", [bytes.toString("base64"), this.config.repeats])
	}
	loopExtent(period: number): number {
		return responseCall("guard-extent", [this.buffer.toString("base64"), period])
	}
	observe(text: string | undefined | null, now = Date.now()): LoopDetection | null {
		const previous = this.buffer
		try {
			this.append(text)
			const decision = responseCall<{ scan: boolean; next: number | null }>("guard-clock", [
				this.config.checkIntervalMs,
				this.next,
				now,
				Boolean(text),
			])
			const hit = decision.scan ? this.scan() : null
			this.next = decision.next
			return hit
		} catch (error) {
			this.buffer = previous
			throw error
		}
	}

	assertSafe(text: string | undefined | null, now = Date.now()): void {
		const hit = this.observe(text, now)
		if (hit) throw new LLMOutputLoopError(hit)
	}
}
