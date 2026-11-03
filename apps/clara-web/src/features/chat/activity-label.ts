import type { ActivityEnvelope } from "@clara/shared"

export function chatActivityLabel(envelope: ActivityEnvelope): string | null {
	const event = envelope.event
	if (envelope.type === "chat.started" || envelope.type === "llm.request.started") return "Preparing response..."
	if (envelope.type === "llm.first_token" || envelope.type === "llm.token")
		return event.channel === "reasoning" ? "Thinking..." : "Responding..."
	if (envelope.type === "tool.call.started" && typeof event.name === "string") return `Running ${event.name}...`
	if (envelope.type === "tool.call.finished") return "Preparing next step..."
	if (["chat.finished", "chat.failed", "chat.cancelled"].includes(envelope.type)) return ""
	return null
}
