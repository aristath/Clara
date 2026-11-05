import { interpretationCall } from "./interpretation-engine.ts"
export function normalizeJsonOutput(raw: string): string {
	return interpretationCall("output", [raw])
}
