import type { RunViewEvent } from "@clara/shared"
export function runStatusColor(status: string): string {
	if (status === "done") return "teal"
	if (status === "error") return "red"
	if (status === "running") return "yellow"
	if (status === "cancelled") return "gray"
	if (status === "interrupted") return "orange"
	return "gray"
}

export function runEventText(event: RunViewEvent): string {
	if (typeof event.payload === "string") return event.payload
	if (event.payload && typeof event.payload === "object") {
		const payload = event.payload as Record<string, unknown>
		for (const key of ["text", "error", "output", "warning", "summary"]) {
			if (typeof payload[key] === "string") return payload[key]
		}
	}
	return JSON.stringify(event.payload, null, 2)
}

export function isErrorNotice(value: string): boolean {
	return /\b(error|failed|invalid|not found|only)\b/i.test(value)
}
