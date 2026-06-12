import { describe, expect, it } from "vitest"
import { GET } from "./route"

describe("activity stream endpoint", () => {
	it("flushes an initial SSE comment immediately", async () => {
		const res = GET({
			request: new Request("http://localhost/api/activity/stream"),
			url: new URL("http://localhost/api/activity/stream"),
		} as unknown as Parameters<typeof GET>[0])

		expect(res.headers.get("content-type")).toBe("text/event-stream")
		const reader = res.body!.getReader()
		const chunk = await reader.read()
		await reader.cancel()

		expect(new TextDecoder().decode(chunk.value)).toContain(": connected")
	})

	it("rejects invalid since values", () => {
		expect(() =>
			GET({
				request: new Request("http://localhost/api/activity/stream"),
				url: new URL("http://localhost/api/activity/stream?since=nope"),
			} as unknown as Parameters<typeof GET>[0]),
		).toThrow(expect.objectContaining({ status: 400 }))
	})
})
