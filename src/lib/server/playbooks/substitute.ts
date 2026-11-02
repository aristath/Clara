import { interpretationCall } from "./interpretation-engine.ts"
export function substitute(template: string, outputs: Map<string, string>, itemStack: string[] = []): string {
	return interpretationCall("substitute", [template, [...outputs], itemStack])
}
