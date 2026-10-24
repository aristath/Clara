import { expect, it } from "vitest"
import { normalizeOutcome } from "./outcome"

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
