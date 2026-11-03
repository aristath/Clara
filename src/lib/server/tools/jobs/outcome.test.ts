import { expect, it } from "vitest"
import { normalizeOutcome } from "./outcome"

it("preserves partial provider output and treats an unsuccessful result as a failure", () => {
	const output = {
		success: false,
		results: [
			{ id: "saved", success: true },
			{ id: "rejected", success: false },
		],
	}
	expect(normalizeOutcome({ ok: true, text: "Native output", data: output })).toEqual({
		ok: false,
		text: "Native output",
		data: { ...output, partialOutcome: true },
	})
})
it("does not mistake accepted status or a successful item for successful batch execution", () => {
	expect(
		normalizeOutcome(
			JSON.stringify({
				results: [
					{ ok: true, id: "saved" },
					{ success: false, error: "rejected" },
				],
			}),
		),
	).toMatchObject({ ok: false, data: { partialOutcome: true } })
	expect(normalizeOutcome(JSON.stringify({ status: "queued" }))).toMatchObject({
		ok: true,
		data: { status: "queued" },
	})
})
