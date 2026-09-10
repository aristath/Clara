import { describe, expect, it, vi } from "vitest"
import { createClaraClient } from "./client"

describe("Clara client context summaries", () => {
	it("loads active summary descriptors from the session endpoint", async () => {
		const fetcher = vi.fn(() =>
			Promise.resolve(
				new Response(JSON.stringify([{ summaryMessageId: 7 }]), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				}),
			),
		) as unknown as typeof fetch
		const client = createClaraClient({ baseUrl: "https://clara.test/", fetcher })

		await expect(client.sessions.contextSummaries("chat/id")).resolves.toEqual([{ summaryMessageId: 7 }])
		expect(fetcher).toHaveBeenCalledWith("https://clara.test/api/sessions/chat%2Fid/context-summaries", undefined)
	})
})
