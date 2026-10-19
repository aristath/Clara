import { describe, expect, it } from "vitest"
import type { MessagePart } from "@clara/shared"
import { toPlanningWireMessages } from "../chat/messages"
import { compactSegments } from "../chat/compact-view"
const imageParts: MessagePart[] = [
	{ type: "text", text: "Just the shortcode, nothing else." },
	{
		type: "tool_call",
		id: "sc-image",
		name: "run_playbook",
		args: { playbook_id: "generate-clara-image" },
		shortcode: { name: "image", revision: "v1", raw: "<image>The kitchen at dusk</image>", notes: [] },
	},
	{
		type: "tool_result",
		id: "sc-image",
		name: "run_playbook",
		result: 'Playbook run "Generate an image" succeeded.\nAsset ID: image-asset',
	},
]
describe("shortcode attribution in model history", () => {
	it("replays the authored element and one receipt without inventing a native call", () => {
		const wire = toPlanningWireMessages({ role: "assistant", content: { parts: imageParts } })
		expect(wire.filter((m) => "tool_calls" in m)).toHaveLength(0)
		expect(wire.filter((m) => m.role === "tool")).toHaveLength(0)
		expect(wire.filter((m) => m.role === "user")).toEqual([expect.objectContaining({ name: "shortcode_receipt" })])
		expect(
			wire
				.filter((m) => m.role === "assistant")
				.flatMap((m) => (typeof m.content === "string" ? [m.content] : []))
				.join(""),
		).toContain("<image>The kitchen at dusk</image>")
		expect(JSON.stringify(wire)).toContain("<image> ✓")
		expect(JSON.stringify(wire)).toContain("image-asset")
	})
	it("keeps a genuinely separate native call separate from the shortcode", () => {
		const parts: MessagePart[] = [
			...imageParts.slice(0, 2),
			{ type: "tool_call", id: "native", name: "set_status", args: { text: "Busy" } },
			...imageParts.slice(2),
			{ type: "tool_result", id: "native", name: "set_status", result: "Updated" },
		]
		const wire = toPlanningWireMessages({ role: "assistant", content: { parts } })
		const calls = wire.flatMap((m) => ("tool_calls" in m ? (m.tool_calls ?? []) : []))
		expect(calls).toHaveLength(1)
		expect(calls[0]).toMatchObject({ id: "native", function: { name: "set_status" } })
		expect(JSON.stringify(wire)).toContain("<image> ✓")
	})
	it("preserves provenance and outcomes in compacted context without executing markup", () => {
		const segments = compactSegments({ role: "assistant", content: { parts: imageParts } })
		const text = segments.map((s) => s.text).join("\n")
		expect(text).toContain("SHORTCODE <image>")
		expect(text).toContain("<image> ✓")
		expect(text).not.toContain("TOOL CALL COMPACTED: run_playbook")
	})
})
