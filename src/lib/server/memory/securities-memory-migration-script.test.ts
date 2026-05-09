import { describe, expect, it, vi } from "vitest"
import { runSecuritiesMemoryMetadataMigration } from "../../../../scripts/migrate-securities-memory-metadata.mjs"

function jsonResponse(body: unknown, init: ResponseInit = {}) {
	return new Response(JSON.stringify(body), {
		status: 200,
		headers: { "content-type": "application/json" },
		...init,
	})
}

describe("securities memory metadata migration script", () => {
	it("dry-runs legacy pipe-delimited securities memories", async () => {
		const fetchMock = vi.fn(async () => jsonResponse({
			items: [
				{
					id: "old-1",
					content: "2026-05-06 | SMSN.EU | thesis | Samsung faces opposing structural forces.",
				},
				{ id: "plain-1", content: "Already clean memory." },
			],
		}))

		const output = await runSecuritiesMemoryMetadataMigration(["--base", "http://app"], { fetch: fetchMock as typeof fetch })

		expect(JSON.parse(output)).toEqual({
			mode: "dry-run",
			scanned: 2,
			candidates: 1,
			sample: [{
				id: "old-1",
				before: "2026-05-06 | SMSN.EU | thesis | Samsung faces opposing structural forces.",
				after: {
					content: "Samsung faces opposing structural forces.",
					tags: ["securities", "SMSN.EU", "thesis"],
					metadata: {
						domain: "securities",
						primary_sector: "securities",
						as_of: "2026-05-06",
						symbol: "SMSN.EU",
						kind: "thesis",
					},
				},
			}],
		})
		expect(fetchMock).toHaveBeenCalledTimes(1)
		expect(fetchMock).toHaveBeenCalledWith("http://app/api/memory/memories?limit=100&offset=0", expect.any(Object))
	})

	it("stores cleaned memories through the API before deleting old records", async () => {
		const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
			if (url.includes("/api/memory/memories?")) {
				return jsonResponse({
					items: [{
						id: "old-1",
						content: "2026-05-06 | SMSN.EU | thesis | Samsung faces opposing structural forces.",
					}],
				})
			}
			if (init?.method === "POST") return jsonResponse({ action: "stored", stored: { id: "new-1" } })
			if (init?.method === "DELETE") return jsonResponse({ ok: true })
			return jsonResponse({ message: "unexpected" }, { status: 500 })
		})

		const output = await runSecuritiesMemoryMetadataMigration(["--base", "http://app", "--execute"], {
			fetch: fetchMock as unknown as typeof fetch,
		})

		expect(JSON.parse(output)).toEqual({
			mode: "execute",
			scanned: 1,
			candidates: 1,
			migrated: 1,
			failed: [],
		})
		expect(fetchMock).toHaveBeenNthCalledWith(2, "http://app/api/memory/dedup-store", expect.objectContaining({
			method: "POST",
			body: JSON.stringify({
				memory: "Samsung faces opposing structural forces.",
				tags: ["securities", "SMSN.EU", "thesis"],
				metadata: {
					domain: "securities",
					primary_sector: "securities",
					as_of: "2026-05-06",
					symbol: "SMSN.EU",
					kind: "thesis",
				},
			}),
		}))
		expect(fetchMock).toHaveBeenNthCalledWith(3, "http://app/api/memory/memories/old-1", expect.objectContaining({
			method: "DELETE",
		}))
	})
})
