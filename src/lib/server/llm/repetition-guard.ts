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
