export interface ToolCall {
	id: string
	name: string
	arguments: string
}

let counter = 0
/** Host-lifetime identities are independent of replaceable model invocations. */
export function toolCallIds(calls: ToolCall[]): ToolCall[] {
	return calls.map((call) => ({ ...call, id: call.id || `acc-${++counter}` }))
}

let xmlCounter = 0
export function xmlToolCallIds(calls: Omit<ToolCall, "id">[]): ToolCall[] {
	return calls.map((call) => ({ id: `xml-${Date.now()}-${xmlCounter++}`, ...call }))
}
