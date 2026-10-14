import { describe, expect, it } from "vitest"
import { decodePlaybookResult, encodePlaybookResult } from "./result"

describe("structured playbook results", () => {
	it("preserves tool data and image attachments through durable text output", () => {
		const result = {
			ok: true,
			text: "Saved image",
			data: { asset_id: "image-1" },
			attachments: [{ assetId: "image-1", alt: "Clara" }],
		}
		expect(decodePlaybookResult(encodePlaybookResult(result))).toEqual(result)
	})

	it("does not reinterpret existing text, identity arrays, or ordinary JSON as tool results", () => {
		for (const output of [
			"hello",
			'[{"id":"reference-1"}]',
			'{"ok":true,"text":"ordinary JSON"}',
			'{"type":"playbook-result","result":{}}',
			"null",
		])
			expect(decodePlaybookResult(output)).toBeNull()
	})
})
