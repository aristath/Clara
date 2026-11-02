import { responseCall } from "./response-engine.ts"
export interface XmlToolCall {
	id: string
	name: string
	arguments: string
}
let counter = 0
export function extractXmlToolCalls(content: string): XmlToolCall[] {
	return responseCall<Omit<XmlToolCall, "id">[]>("xml", [content]).map((call) => ({
		id: `xml-${Date.now()}-${counter++}`,
		...call,
	}))
}
export function stripXmlToolCalls(content: string): string {
	return responseCall("strip-xml", [content])
}
