import { toolResultStatus } from "../../../browser/index.js"
export function toolCallStatus(call, results, streaming) {
	const result = results.get(call.id)
	if (!result) return streaming ? "running" : "pending"
	return toolResultStatus(result)
}
