import { GoTransportError } from "../../core/go-engine.ts"
import { conversationQuery } from "../../chat/conversation-engine.ts"
import { encodeGoValues, decodeGoValues, type SpecialNumber } from "../../core/go-values.ts"
import { llmString } from "../../llm/strings.ts"

export function workflowErrors() {
	return {
		string: llmString("tool_errors.string_required", { field: "{field}" }),
		required: llmString("tool_errors.field_required", { field: "{field}" }),
		number: llmString("tool_errors.finite_number_required", { field: "{field}" }),
	}
}
export function workflowCall<T>(command: string, fields: Record<string, unknown>): T {
	const encoded = encodeGoValues({ op: "workflow", command, ...fields })
	const calculate = () => {
		const reply = conversationQuery<{ value: T; error?: string; numbers?: SpecialNumber[] }>(encoded)
		if (reply.error !== undefined) throw new Error(reply.error)
		return decodeGoValues(reply).value
	}
	try {
		return calculate()
	} catch (error) {
		if (!(error instanceof GoTransportError && error.recoverable)) throw error
		return calculate()
	}
}
