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

describe("Clara client autonomy heartbeat", () => {
	it("loads and saves HEARTBEAT.md through the bounded autonomy endpoint", async () => {
		const fetcher = vi
			.fn()
			.mockResolvedValueOnce(
				new Response(
					JSON.stringify({ content: "Check the garden.\n", filename: "HEARTBEAT.md", maxBytes: 32_768 }),
					{
						status: 200,
						headers: { "Content-Type": "application/json" },
					},
				),
			)
			.mockResolvedValueOnce(
				new Response(JSON.stringify({ ok: true }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				}),
			) as unknown as typeof fetch
		const client = createClaraClient({ baseUrl: "https://clara.test/", fetcher })

		await expect(client.autonomy.heartbeat.get()).resolves.toMatchObject({ filename: "HEARTBEAT.md" })
		await expect(client.autonomy.heartbeat.save("Notice the weather.\n")).resolves.toEqual({ ok: true })
		expect(fetcher).toHaveBeenNthCalledWith(1, "https://clara.test/api/autonomy/heartbeat", undefined)
		expect(fetcher).toHaveBeenNthCalledWith(2, "https://clara.test/api/autonomy/heartbeat", {
			method: "PUT",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ content: "Notice the weather.\n" }),
		})
	})
})

it("sends media tag and people filters as separate exact labels, preserving commas", async () => {
	const fetcher = vi.fn().mockResolvedValue(
		new Response(JSON.stringify({ items: [], total: 0, sizeBytes: 0 }), {
			headers: { "Content-Type": "application/json" },
		}),
	) as unknown as typeof fetch
	const client = createClaraClient({ baseUrl: "https://clara.test/", fetcher })
	await client.media.list({
		tags: ["identity-seed", "warm, calm"],
		keywords: ["calm", "three-quarters"],
		people: ["Clara", "Aristath"],
		limit: 5,
	})
	const url = new URL(vi.mocked(fetcher).mock.calls[0][0] as string)
	expect(url.searchParams.getAll("tags")).toEqual(["identity-seed", "warm, calm"])
	expect(url.searchParams.getAll("people")).toEqual(["Clara", "Aristath"])
	expect(url.searchParams.get("limit")).toBe("5")
	expect(url.searchParams.getAll("keywords")).toEqual(["calm", "three-quarters"])
})
