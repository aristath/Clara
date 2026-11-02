import { interpretationCall } from "./interpretation-engine.ts"
export function parseItems(raw: string, parseAs: "lines" | "json-array"): { items: string[] } {
	return interpretationCall("items", [raw, parseAs])
}
export function parseYesNoAnswer(raw: string): "true" | "false" {
	return interpretationCall("yes-no", [raw])
}
export function normalizeJsonOutput(raw: string): string {
	return interpretationCall("output", [raw])
}
export function formatLoopSummary(count: number, iterationOutputs: string[] = []): string {
	return interpretationCall("summary", [count, iterationOutputs])
}
