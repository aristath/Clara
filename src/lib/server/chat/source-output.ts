import { responseCall } from "../llm/response-engine.ts"
export class SourceOutputGuard {
	private state: unknown
	private passthrough = false
	push(text: string, final = false): string {
		if (this.passthrough) return text
		const reply = responseCall<{ state: unknown; output: string; passthrough: boolean }>("source-push", [
			this.state,
			text,
			final,
		])
		this.passthrough = reply.passthrough
		this.state = this.passthrough ? undefined : reply.state
		return reply.output
	}
	finish(): string {
		return this.push("", true)
	}
}
