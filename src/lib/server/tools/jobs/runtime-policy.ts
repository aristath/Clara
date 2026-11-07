import { songyaWriteToolNames } from "../../memory/songya"
import { workflowNames } from "../workflows/spec"

export function jobFacts() {
	return {
		songyaWrites: [...songyaWriteToolNames],
		workflows: [...workflowNames],
	}
}
