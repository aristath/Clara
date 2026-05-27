import { describe, expect, it } from "vitest"

describe("app route", () => {
	it("redirects /app to a concrete React route", async () => {
		const { GET } = await import("./+server")
		await expect(GET()).rejects.toMatchObject({
			status: 307,
			location: "/app/overview",
		})
	})
})
