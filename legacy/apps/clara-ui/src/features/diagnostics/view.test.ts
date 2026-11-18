import { expect, it } from "vitest"
import type { ActivityEnvelope, DiagnosticsResponse } from "../../browser/index.js"
import { activityDetail, capacityPercent, diagnosticMetrics, mergeActivityEvents } from "./view.js"
const event = (seq: number, type = "chat.updated", payload: Record<string, unknown> = {}): ActivityEnvelope => ({
	seq,
	type,
	event: payload,
	ts: "2026-11-05T00:00:00Z",
})
it("preserves service fallback details and disk thresholds", () => {
	const data: DiagnosticsResponse = {
		now: 1,
		uptimeSeconds: 1,
		settings: { defaultModel: " model " },
		defaultModelCapabilities: {},
		llm: { ok: true },
		mcp: { ok: true, configured: 2, connected: [{ name: "tools", tools: 3 }] },
		disk: { capacity: "90.5%", available: "9G", mount: "/workspace" },
	}
	expect(diagnosticMetrics(data)).toEqual([
		{ label: "LLM", value: "healthy", detail: "model", color: "teal" },
		{ label: "MCP", value: "1/2", detail: "tools:3", color: "teal" },
		{
			label: "Disk",
			value: "90.5%",
			detail: "9G free on /workspace",
			color: "red",
		},
	])
	expect(capacityPercent("200 %")).toBe(100)
	expect(capacityPercent("unavailable")).toBe(0)
	expect(
		diagnosticMetrics({
			...data,
			settings: {},
			llm: { ok: false, error: "Unavailable" },
			mcp: { ok: false, error: "MCP error" },
			disk: { capacity: "75%" },
		}),
	).toMatchObject([
		{ value: "offline", detail: "Unavailable", color: "red" },
		{ value: "error", detail: "MCP error" },
		{ color: "teal" },
	])
	expect(diagnosticMetrics({ ...data, disk: { capacity: "90%" } })[2].color).toBe("orange")
})
it("keeps discovery details and the original safe string fallback order", () => {
	expect(
		activityDetail(
			event(1, "capability.discovery.completed", {
				name: "Search",
				group: "files",
				text: "ignored",
			}),
		),
	).toBe("Search: files")
	expect(activityDetail(event(1, "capability.discovery.started", { query: "documents" }))).toBe(
		"Capability discovery: documents",
	)
	expect(activityDetail(event(1, "capability.discovery.started"))).toBe("capability.discovery.started")
	expect(activityDetail(event(1, "failure", { text: 4, error: "Bad", name: "Later" }))).toBe("Bad")
	expect(activityDetail(event(1, "empty", { text: { private: true } }))).toBe("empty")
})
it("retains 30 unique newest non-heartbeat events through late checks and replay", () => {
	const rows = Array.from({ length: 35 }, (_, i) => event(i + 1))
	const merged = mergeActivityEvents(rows.slice(5), [
		event(2),
		event(35, "chat.updated", { text: "replayed" }),
		event(100, "system.heartbeat"),
	])
	expect(merged).toHaveLength(30)
	expect(merged[0].event.text).toBe("replayed")
	expect(merged.at(-1)?.seq).toBe(6)
	expect(merged.map((e) => e.seq)).toEqual(Array.from({ length: 30 }, (_, i) => 35 - i))
})
