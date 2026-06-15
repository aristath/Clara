/**
 * Accumulates OpenAI-style streamed `tool_calls` deltas into canonical calls.
 * This is the single, backend-agnostic merge used by both the chat and autonomy
 * loops, so they can no longer drift. It tolerates the irregularities local
 * backends produce: a name split across deltas, fragments with no index, gaps
 * and out-of-order indices, missing ids, and empty arguments.
 */
export interface ToolCall {
	id: string
	name: string
	/** Arguments as a JSON object string, ready for the OpenAI tool message. */
	arguments: string
}

/** The fields we read from a streamed delta; OpenAI's delta is assignable to it. */
export interface ToolCallDelta {
	index?: number
	id?: string
	function?: { name?: string; arguments?: string }
}

let counter = 0

export class ToolCallAccumulator {
	private readonly byIndex = new Map<number, { id: string; name: string; arguments: string }>()
	private lastIndex = 0

	add(delta: ToolCallDelta): void {
		const index = delta.index ?? this.lastIndex
		this.lastIndex = index
		const call = this.byIndex.get(index) ?? { id: "", name: "", arguments: "" }
		if (delta.id) call.id = delta.id
		if (delta.function?.name) call.name += delta.function.name
		if (delta.function?.arguments) call.arguments += delta.function.arguments
		this.byIndex.set(index, call)
	}

	/** Canonical calls, ordered by index; nameless partials are dropped. */
	result(): ToolCall[] {
		return [...this.byIndex.entries()]
			.sort(([a], [b]) => a - b)
			.map(([, call]) => call)
			.filter((call) => call.name !== "")
			.map((call) => ({
				id: call.id || `acc-${++counter}`,
				name: call.name,
				arguments: call.arguments || "{}",
			}))
	}
}
