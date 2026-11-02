import { responseCall } from "../llm/response-engine.ts"
export class ThinkTagWrapper {
	private state = ""
	private step(method: string, args: unknown[]): string {
		const reply = responseCall<{ state: string; output: string }>("wrap", [this.state, method, ...args])
		this.state = reply.state
		return reply.output
	}
	push(kind: "reasoning" | "content", text: string): string {
		return this.step("push", [kind, text])
	}
	finalize(): string {
		return this.step("finalize", [])
	}
}
