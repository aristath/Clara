import { responseCall } from "../response-engine.ts"
/** Raw fragments for the shared agent decoder. Go owns their assembly;
 * chat's separate provider-delta contract uses the same native owner. */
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
/** Process-lifetime identities survive replacement of the interpretation worker. */
export function toolCallIds(calls: ToolCall[]): ToolCall[] {
	return calls.map((call) => ({ ...call, id: call.id || `acc-${++counter}` }))
}
export class ToolCallAccumulator {
	private readonly deltas: ToolCallDelta[] = []
	add(delta: ToolCallDelta): void {
		this.deltas.push({
			index: delta.index,
			id: delta.id,
			function: delta.function ? { name: delta.function.name, arguments: delta.function.arguments } : undefined,
		})
	}
	result(): ToolCall[] {
		return toolCallIds(responseCall("calls", [this.deltas]))
	}
}
