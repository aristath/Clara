import { describe, expect, it } from "vitest"
import { inlineActionData, type MessagePart, type ToolCallPart } from "@clara/shared"
import { toPlanningWireMessages, messageParamText } from "../chat/messages"
import { compactSegments } from "../chat/compact-view"
const imageParts: MessagePart[] = [
	{ type: "text", text: "Here is the kitchen." },
	{
		type: "tool_call",
		id: "sc-image",
		name: "run_playbook",
		args: { playbook_id: "generate-clara-image" },
		shortcode: {
			name: "illustration",
			revision: "v1",
			raw: "<illustration>The kitchen at dusk</illustration>",
			notes: [],
		},
	},
	{ type: "tool_result", id: "sc-image", name: "run_playbook", result: "Playbook succeeded. Asset ID: image-asset" },
]
const observation = (content: string) => JSON.parse(content.split("\n")[1]) as Record<string, unknown>
describe("inline action attribution in model history", () => {
	it.each(['"', "'"])("preserves a visible split body after a quoted > attribute (%s)", (quote) => {
		const call: ToolCallPart = {
			...(imageParts[1] as ToolCallPart),
			shortcode: {
				...(imageParts[1] as ToolCallPart).shortcode!,
				raw: `<illustration prompt=${quote}a > b${quote}>The kitchen at dusk</illustration>`,
			},
		}
		const parts: MessagePart[] = [
			{ type: "text", text: "The kitchen " },
			{ type: "text", text: "at dusk" },
			call,
			imageParts[2],
		]
		const intent = JSON.parse(inlineActionData(call, parts)) as Record<string, unknown>
		expect(intent).toMatchObject({ call_id: call.id, content_ref: call.id })
		expect(intent).not.toHaveProperty("expression")
		const result = compactSegments({ role: "assistant", content: { parts } })
		const outcome = result
			.filter((segment) => segment.type === "marker")
			.map((segment) => JSON.parse(segment.text) as Record<string, unknown>)
		expect(outcome).toContainEqual(expect.objectContaining({ content_ref: call.id, status: "completed" }))
	})
	it("retains hidden expression and one receipt as data without inventing assistant words or native calls", () => {
		const wire = toPlanningWireMessages({ role: "assistant", content: { parts: imageParts } })
		expect(wire.map((m) => m.role)).toEqual(["assistant", "system", "system"])
		expect(wire[0].content).toBe("Here is the kitchen.")
		expect(observation(messageParamText(wire[1]))).toMatchObject({
			kind: "inline_action",
			name: "illustration",
			call_id: "sc-image",
			expression: "<illustration>The kitchen at dusk</illustration>",
		})
		expect(messageParamText(wire[1])).not.toContain("<illustration>")
		expect(observation(messageParamText(wire[2]))).toMatchObject({
			kind: "inline_action_result",
			name: "illustration",
			status: "completed",
		})
		expect(JSON.stringify(wire)).toContain("image-asset")
		expect(wire.some((m) => "tool_calls" in m || m.role === "tool")).toBe(false)
	})
	it("keeps a genuinely separate native call paired with its result", () => {
		const parts: MessagePart[] = [
			...imageParts.slice(0, 2),
			{ type: "tool_call", id: "native", name: "presence_write", args: { text: "Busy" } },
			...imageParts.slice(2),
			{ type: "tool_result", id: "native", name: "presence_write", result: "Updated" },
		]
		const wire = toPlanningWireMessages({ role: "assistant", content: { parts } })
		const index = wire.findIndex((m) => "tool_calls" in m)
		expect(wire[index]).toMatchObject({
			role: "assistant",
			tool_calls: [{ id: "native", function: { name: "presence_write" } }],
		})
		expect(wire[index + 1]).toMatchObject({ role: "tool", tool_call_id: "native" })
		expect(wire.filter((m) => m.role === "tool")).toHaveLength(1)
	})
	it.each([false, true])(
		"includes visible action content once in recent and compact history (new metadata=%s)",
		(metadata) => {
			const parts: MessagePart[] = [
				{ type: "text", text: "The kitchen at dusk" },
				{
					...imageParts[1],
					shortcode: {
						...(imageParts[1] as import("@clara/shared").ToolCallPart).shortcode!,
						...(metadata ? { visible: true } : {}),
					},
				} as MessagePart,
				imageParts[2],
			]
			const wire = toPlanningWireMessages({ role: "assistant", content: { parts } })
			expect(JSON.stringify(wire).split("The kitchen at dusk")).toHaveLength(2)
			const segments = compactSegments({ role: "assistant", content: { parts } })
			expect(JSON.stringify(segments).split("The kitchen at dusk")).toHaveLength(2)
		},
	)
	it("preserves intent and status in compact history using escaped data", () => {
		const segments = compactSegments({ role: "assistant", content: { parts: imageParts } })
		const observations = segments.filter((s) => s.type === "marker").map((s) => JSON.parse(s.text) as unknown)
		expect(observations).toMatchObject([
			{
				kind: "inline_action_result",
				name: "illustration",
				status: "completed",
				expression: "<illustration>The kitchen at dusk</illustration>",
			},
		])
		expect(segments.map((s) => s.text).join("\n")).not.toContain("<illustration>")
	})
})
