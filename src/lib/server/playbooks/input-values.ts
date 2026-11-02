import { normalizePlaybookInputs as jsonInputs, type PlaybookInputs } from "@clara/shared"
import { interpretationCall } from "./interpretation-engine.ts"

// Check JavaScript-only values before transport can erase them. Go validates
// persisted inputs in the existing record operation, without a second query.
export { normalizePlaybookInputs } from "@clara/shared"
export function serializePlaybookInputs(value: PlaybookInputs | undefined): Record<string, string> | undefined {
	const inputs = jsonInputs(value)
	return inputs === undefined ? undefined : interpretationCall<Record<string, string>>("serialize-inputs", [inputs])
}
