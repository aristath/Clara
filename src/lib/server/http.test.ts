import { describe, expect, it } from "vitest"
import { errorStatus } from "../../../apps/clara-ui/src/browser/index.js"
import { readJsonObjectBody, readOptionalJsonObjectBody } from "./http"

function jsonRequest(body: string): Request {
	return new Request("http://test", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body,
	})
}

describe("server HTTP request helpers", () => {
	it("parses JSON object request bodies", async () => {
		await expect(readJsonObjectBody(jsonRequest('{"ok":true}'))).resolves.toEqual({ ok: true })
	})

	it("returns 400 for malformed JSON", async () => {
		try {
			await readJsonObjectBody(jsonRequest("{bad"))
			throw new Error("expected helper to throw")
		} catch (err) {
			expect(errorStatus(err)).toBe(400)
		}
	})

	it("allows empty optional object bodies but still rejects malformed JSON", async () => {
		await expect(readOptionalJsonObjectBody(jsonRequest(""))).resolves.toEqual({})
		try {
			await readOptionalJsonObjectBody(jsonRequest("{bad"))
			throw new Error("expected helper to throw")
		} catch (err) {
			expect(errorStatus(err)).toBe(400)
		}
	})
})
