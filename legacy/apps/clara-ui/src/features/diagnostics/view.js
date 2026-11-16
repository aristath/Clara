import { firstNonEmpty } from "../../browser/index.js"
export function capacityPercent(value) {
	if (!value) return 0
	const match = /(\d+(?:\.\d+)?)\s*%/.exec(value)
	return match ? Math.min(100, Number(match[1])) : 0
}
export function diagnosticMetrics(data) {
	const percent = capacityPercent(data.disk?.capacity)
	return [
		{
			label: "LLM",
			value: data.llm?.ok ? "healthy" : "offline",
			detail: firstNonEmpty(data.settings.defaultModel, data.llm?.error) ?? "no default model",
			color: data.llm?.ok ? "teal" : "red",
		},
		{
			label: "MCP",
			value: data.mcp?.ok ? `${data.mcp.connected?.length ?? 0}/${data.mcp.configured ?? 0}` : "error",
			detail:
				firstNonEmpty(
					data.mcp?.connected?.map((server) => `${server.name}:${server.tools}`).join(" · "),
					data.mcp?.error,
				) ?? "none",
			color: data.mcp?.ok ? "teal" : "red",
		},
		{
			label: "Disk",
			value: data.disk?.capacity ?? "?",
			detail: `${data.disk?.available ?? "?"} free on ${data.disk?.mount ?? "?"}`,
			color: percent > 90 ? "red" : percent > 75 ? "orange" : "teal",
		},
	]
}
export function stringField(value) {
	return typeof value === "string" ? value : ""
}
export function activityDetail(event) {
	const payload = event.event
	if (event.type.startsWith("capability.discovery.")) {
		const target = stringField(payload.group) || stringField(payload.query)
		return target ? `${stringField(payload.name) || "Capability discovery"}: ${target}` : event.type
	}
	return (
		stringField(payload.text) ||
		stringField(payload.error) ||
		stringField(payload.name) ||
		stringField(payload.status) ||
		stringField(payload.channel) ||
		event.type
	)
}
/** Retain the predecessor's 30-event buffer even when auth checks finish out of order. */
/** @param {import("../../browser/index.js").ActivityEnvelope[]} current
 * @param {import("../../browser/index.js").ActivityEnvelope[]} incoming
 * @returns {import("../../browser/index.js").ActivityEnvelope[]} */
export function mergeActivityEvents(current, incoming) {
	const events = new Map(current.map((event) => [event.seq, event]))
	for (const event of incoming) if (event.type !== "system.heartbeat") events.set(event.seq, event)
	return [...events.values()].sort((a, b) => b.seq - a.seq).slice(0, 30)
}
