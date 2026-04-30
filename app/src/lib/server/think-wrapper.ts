/**
 * Wraps assistant streaming chunks in <think>…</think> tags so reasoning
 * content can be visually distinguished from regular content.
 *
 * The previous in-line implementation in api/chat/+server.ts checked
 * `assistantContent.includes("<think>")` to decide whether to open or
 * close, which broke when reasoning chunks arrived after content began
 * streaming. This explicit state machine handles every interleaving
 * order: reasoning-only, content-only, reasoning→content, content→
 * reasoning, alternating, and empty input.
 */
type Mode = "idle" | "in-think" | "in-content"

export class ThinkTagWrapper {
	private mode: Mode = "idle"

	/**
	 * Append a chunk and return the user-visible string with <think> /
	 * </think> tags inserted at the correct boundaries.
	 */
	push(kind: "reasoning" | "content", text: string): string {
		if (!text) return ""
		if (kind === "reasoning") {
			if (this.mode === "in-content") {
				// content was streaming and reasoning has resumed — drop into a fresh <think>
				this.mode = "in-think"
				return `<think>${text}`
			}
			if (this.mode === "idle") {
				this.mode = "in-think"
				return `<think>${text}`
			}
			return text
		}
		// kind === "content"
		if (this.mode === "in-think") {
			this.mode = "in-content"
			return `</think>${text}`
		}
		this.mode = "in-content"
		return text
	}

	/**
	 * Call once the stream is finished. Closes any unterminated <think>.
	 */
	finalize(): string {
		if (this.mode === "in-think") {
			this.mode = "idle"
			return "</think>"
		}
		this.mode = "idle"
		return ""
	}
}
