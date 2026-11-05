import { afterEach, expect, it, vi } from "vitest"
import type { Settings } from "$lib/types/settings"
import * as settings from "$lib/server/core/settings"
import { responseFromThrown } from "../../../route-adapter"
import { GET as list, POST as create } from "./memories/route"
import { GET as stats } from "./stats/route"
import { GET as get, PATCH as edit } from "./memories/[id]/route"
import { markdownMemoryEngine } from "$lib/server/memory/markdown-config"
import { patchMemoryRecord } from "$lib/server/memory/records"

// Exercise real store selection and HTTP error serialization, without a database mock.
afterEach(() => vi.restoreAllMocks())
it("serves Markdown memory over HTTP without selecting a backend", async () => {
	vi.spyOn(settings, "loadSettings").mockResolvedValue({} as Settings)
	expect((await stats()).status).toBe(200)
	const created = await create({
		request: new Request("http://test/api/memory/memories", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ content: "A default Markdown memory.", originalAccount: "The original words." }),
		}),
	} as Parameters<typeof create>[0])
	expect(created.status).toBe(201)
	const { id } = (await created.json()) as { id: string }
	const listed = await list({ url: new URL("http://test/api/memory/memories") } as Parameters<typeof list>[0])
	expect(listed.status).toBe(200)
	expect(JSON.stringify(await listed.json())).toContain(id)
})

it("requires the version the browser read and reports a stale write as HTTP 409 without losing newer content", async () => {
	const config = {
		memoryStore: { userId: "http-version-test", collectionName: "memories" },
	} as Settings
	vi.spyOn(settings, "loadSettings").mockResolvedValue(config)
	const created = await create({
		request: new Request("http://test/api/memory/memories", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ content: "An initial memory.", originalAccount: "The initial words." }),
		}),
	} as Parameters<typeof create>[0])
	const { id } = (await created.json()) as { id: string }
	const opened = (await (await get({ params: { id } } as unknown as Parameters<typeof get>[0])).json()) as {
		hash: string
	}
	const engine = markdownMemoryEngine(config)
	await patchMemoryRecord(engine, id, opened.hash, { body: "Clara's latest correction." })
	const request = (body: Record<string, unknown>) =>
		edit({
			params: { id },
			request: new Request("http://test/api/memory/memories", {
				method: "PATCH",
				headers: { "content-type": "application/json" },
				body: JSON.stringify(body),
			}),
		} as unknown as Parameters<typeof edit>[0])
	const failure = await request({
		expectedHash: opened.hash,
		content: "The stale browser's memory.",
		originalAccount: "The stale words.",
	}).catch((error: unknown) => error)
	expect(responseFromThrown(failure, true).status).toBe(409)
	const latest = (await (await get({ params: { id } } as unknown as Parameters<typeof get>[0])).json()) as {
		hash: string
		content: string
		originalAccounts: { text: string }[]
	}
	expect(latest.content).toBe("Clara's latest correction.")
	expect(latest).not.toHaveProperty("originalAccounts")
	await expect(request({ content: "No version supplied." })).rejects.toMatchObject({ status: 400 })
	expect((await request({ expectedHash: latest.hash, content: "A reviewed correction." })).status).toBe(200)
})

it("reuses the existing durable publication receipt when a browser retries a lost create response", async () => {
	const config = { memoryStore: { userId: "http-create-retry", collectionName: "memories" } } as Settings
	vi.spyOn(settings, "loadSettings").mockResolvedValue(config)
	const body = {
		requestId: "browser-create-1",
		content: "A retained create intent.",
		title: "",
		tags: ["personal"],
		metadata: { event_time: { date: "2008" } },
	}
	const request = (input: object) =>
		create({
			request: new Request("http://test/api/memory/memories", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify(input),
			}),
		} as Parameters<typeof create>[0])
	const first = (await (await request(body)).json()) as { id: string }
	const retry = (await (await request(body)).json()) as { id: string; replayed: boolean }
	expect(retry).toMatchObject({ id: first.id, replayed: true })
	const memories = (await (
		await list({ url: new URL("http://test/api/memory/memories") } as Parameters<typeof list>[0])
	).json()) as { total: number }
	expect(memories.total).toBe(1)
	await expect(request({ ...body, content: "Different content under the old request" })).rejects.toThrow(
		"different or edited content",
	)
	const saved = (await (await get({ params: { id: first.id } } as unknown as Parameters<typeof get>[0])).json()) as {
		content: string
	}
	expect(saved.content).toBe(body.content)
	await expect(request({ ...body, requestId: 12 })).rejects.toMatchObject({ status: 400 })
})

it("rejects a browser draft's old collection before reads or mutations while older unscoped clients remain supported", async () => {
	const config = { memoryStore: { userId: "http-collection-guard", collectionName: "current" } } as Settings
	vi.spyOn(settings, "loadSettings").mockResolvedValue(config)
	const request = new Request("http://test/api/memory/memories", {
		method: "POST",
		headers: { "content-type": "application/json", "x-clara-memory-collection": "/an/older/collection" },
		body: JSON.stringify({ requestId: "old-draft", content: "Must stay in the original collection." }),
	})
	await expect(create({ request } as Parameters<typeof create>[0])).rejects.toMatchObject({ status: 409 })
	const guarded = new Request("http://test/api/memory/memories", {
		headers: { "x-clara-memory-collection": "/an/older/collection" },
	})
	await expect(
		list({ request: guarded, url: new URL(guarded.url) } as Parameters<typeof list>[0]),
	).rejects.toMatchObject({ status: 409 })
	const valid = new Request(guarded.url, {
		headers: { "x-clara-memory-collection": encodeURIComponent(markdownMemoryEngine(config).root) },
	})
	const validList = await list({ request: valid, url: new URL(valid.url) } as Parameters<typeof list>[0])
	expect(validList.status).toBe(200)

	expect(
		((await (await list({ url: new URL(guarded.url) } as Parameters<typeof list>[0])).json()) as { total: number })
			.total,
	).toBe(0)
})
