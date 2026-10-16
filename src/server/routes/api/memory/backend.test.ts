import { afterEach, expect, it, vi } from "vitest"
import type { Settings } from "$lib/types/settings"
import * as settings from "$lib/server/core/settings"
import { responseFromThrown } from "../../../route-adapter"
import { GET as list, POST as create } from "./memories/route"
import { GET as stats } from "./stats/route"

// Exercise real store selection and HTTP error serialization, without a database mock.
afterEach(() => vi.restoreAllMocks())
it.each([undefined, "mem0"] as const)("exposes an actionable setup error over HTTP for backend %s", async (backend) => {
	vi.spyOn(settings, "loadSettings").mockResolvedValue({ memoryStore: { backend } } as Settings)
	const handlers = [
		() => stats(),
		() => list({ url: new URL("http://test/api/memory/memories") } as Parameters<typeof list>[0]),
		() =>
			create({
				request: new Request("http://test/api/memory/memories", {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({ memory: "An example." }),
				}),
			} as Parameters<typeof create>[0]),
	]
	for (const handler of handlers) {
		const failure = await handler().then(
			() => null,
			(error: unknown) => error,
		)
		const response = responseFromThrown(failure, true)
		expect(response.status).toBe(503)
		const body = (await response.json()) as { message: string }
		expect(body.message).toContain("Select Markdown files in Settings > Memory")
	}
})
