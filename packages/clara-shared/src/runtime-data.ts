/** Runtime observations are data, never executable inline action syntax. */
export function runtimeJson(value: unknown): string {
	return JSON.stringify(value).replace(/[<>&]/g, (ch) => ({ "<": "\\u003c", ">": "\\u003e", "&": "\\u0026" })[ch]!)
}
export function runtimeData(value: unknown): string {
	return `<clara_runtime>\n${runtimeJson(value)}\n</clara_runtime>`
}
export function isRuntimeObservation(message: { role: string; name?: string }): boolean {
	return message.role === "user" && (message.name === "clara_runtime" || message.name === "shortcode_receipt")
}
