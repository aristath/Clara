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

it("requires the version the browser read and reports a stale write as HTTP 409 without losing newer evidence", async () => {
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
	await patchMemoryRecord(
		engine,
		id,
		opened.hash,
		{ body: "Clara's latest correction." },
		{ evidence: { original_account: "The corrected words." } },
	)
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
	expect(latest.originalAccounts).toEqual([{ text: "The corrected words." }])
	await expect(request({ content: "No version supplied." })).rejects.toMatchObject({ status: 400 })
	expect((await request({ expectedHash: latest.hash, content: "A reviewed correction." })).status).toBe(200)
})
