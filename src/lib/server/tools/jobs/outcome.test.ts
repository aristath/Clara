import { expect, it } from "vitest"
import { externalJobs, normalizeOutcome } from "./outcome"
import type { ToolJob } from "./store"

it.each(["phone_device_command_status", "phone_notification_command_status"])(
	"returns %s snapshots without tracking them as newly submitted work",
	(name) => {
		expect(
			externalJobs({ name } as ToolJob, {
				ok: true,
				text: "Pending",
				data: { command: { id: "command", status: "pending_confirmation" } },
			}),
		).toEqual([])
	},
)
it("preserves partial mail output and treats protocol rejection as a failure", () => {
	const output = {
		methodResponses: [
			["Email/set", { created: { good: { id: "mail" } }, notCreated: { bad: { type: "forbidden" } } }, "call"],
		],
	}
	expect(normalizeOutcome("himalaya_message_move", { ok: true, text: "Native output", data: { output } })).toEqual({
		ok: false,
		text: "Native output",
		data: { output, partialOutcome: true },
	})
})
it("does not mistake accepted status or a successful item for successful batch execution", () => {
	expect(
		normalizeOutcome(
			"action",
			JSON.stringify({
				results: [
					{ ok: true, id: "saved" },
					{ success: false, error: "rejected" },
				],
			}),
		),
	).toMatchObject({ ok: false, data: { partialOutcome: true } })
	expect(normalizeOutcome("action", JSON.stringify({ status: "queued" }))).toMatchObject({
		ok: true,
		data: { status: "queued" },
	})
})
