import { responseCall } from "../llm/response-engine.ts"
/** Go decides when raw held text can be released. The host retains its bytes through worker loss. */
export class ReasoningBuffer {
	private state: unknown
	private held: string[] = []
	push(text: string, final = false): string {
		const reply = responseCall<{ state: unknown; parts: { kind: "text" | "hold" | "flush"; text: string }[] }>(
			"reasoning-push",
			[this.state, text, final],
		)
		this.state = reply.state
		const output: string[] = []
		for (const part of reply.parts) {
			if (part.kind === "hold") this.held.push(part.text)
			else if (part.kind === "flush") {
				output.push(this.held.join(""))
				this.held = []
			} else output.push(part.text)
		}
		return output.join("")
	}
	finish(): string {
		return this.push("", true)
	}
}
