import {
	normalizePlaybookInputs as jsonInputs,
	type PlaybookInputs,
} from "../../../../apps/clara-ui/src/browser/index.js"
import { interpretationCall } from "./interpretation-engine.ts"

// Check JavaScript-only values before transport can erase them. Go validates
// persisted inputs in the existing record operation, without a second query.
export { normalizePlaybookInputs } from "../../../../apps/clara-ui/src/browser/index.js"
export function serializePlaybookInputs(value: PlaybookInputs | undefined): Record<string, string> | undefined {
	const inputs = jsonInputs(value)
	return inputs === undefined ? undefined : interpretationCall<Record<string, string>>("serialize-inputs", [inputs])
}
