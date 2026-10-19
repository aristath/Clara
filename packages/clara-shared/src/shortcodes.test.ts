import { describe, expect, it } from "vitest"
import { normalizeContent, parseChatStreamLine, type ToolCallPart, type ToolResultPart } from "./index"
import { shortcodeLabel, shortcodeReceipt } from "./shortcodes"
const call: ToolCallPart = {
	type: "tool_call",
	id: "sc-image",
	name: "run_playbook",
	args: {},
	shortcode: { name: "image", raw: "<image>A garden</image>", revision: "v1", notes: [] },
}
const result = (text: string, id = call.id, isError = false): ToolResultPart => ({
	type: "tool_result",
	id,
	name: "run_playbook",
	result: text,
	...(isError ? { isError: true } : {}),
})
describe("shortcode receipts", () => {
	it("keeps failure labels brief and shows the cause rather than the job envelope", () => {
		expect(
			shortcodeLabel(
				{ name: "image", callId: call.id, status: "failed" },
				"Background job job-1 failed.\nError: Image service unavailable\nDiagnostics",
			),
		).toBe("<image> failed: Image service unavailable")
	})
	it.each([
		[result("Image saved"), "<image> ✓"],
		[result('Tool job accepted.\n{"job_id":"job-1"}'), "<image> pending"],
		[result("Error: unavailable", call.id, true), "<image> failed"],
		[result('Error: interrupted\n{"outcomeUnknown":true}', call.id, true), "<image> unknown"],
	])("attributes the canonical outcome to the original element", (receipt, label) => {
		expect(shortcodeLabel(shortcodeReceipt(receipt, [call, receipt])!)).toBe(label)
	})
	it.each(["succeeded", "failed", "unknown", "cancelled"])(
		"attributes delayed %s outcomes in older transcripts without metadata",
		(status) => {
			const accepted = result('Tool job accepted.\n{"job_id":"job-1"}')
			const final = result(
				`Background job job-1 ${status}.`,
				"job-result:job-1",
				status === "failed" || status === "unknown",
			)
			expect(shortcodeReceipt(final, [call, accepted, final])).toMatchObject({
				name: "image",
				callId: call.id,
				jobId: "job-1",
				status: status === "succeeded" ? "completed" : status,
			})
		},
	)
	it("preserves explicit origin/status through history normalization and streaming", () => {
		const receipt = {
			...result("saved"),
			shortcode: { name: "image", callId: call.id, status: "completed" as const },
		}
		expect(normalizeContent({ parts: [receipt] }).parts[0]).toMatchObject(receipt)
		expect(parseChatStreamLine(JSON.stringify(receipt))).toMatchObject(receipt)
	})
	it("does not infer shortcode use from a tool's name or call-id prefix alone", () => {
		expect(shortcodeReceipt(result("saved"), [{ ...call, shortcode: undefined }])).toBeUndefined()
	})
})
