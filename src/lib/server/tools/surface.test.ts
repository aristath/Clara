import { afterEach, describe, expect, it, vi } from "vitest"
import { surfaceTools } from "./surface"
import type { ToolResult } from "./types"

const originalUrl = process.env.CLARA_SURFACE_URL

afterEach(() => {
	if (originalUrl === undefined) {
		delete process.env.CLARA_SURFACE_URL
	} else {
		process.env.CLARA_SURFACE_URL = originalUrl
	}
	vi.unstubAllGlobals()
})

describe("surface tools", () => {
	it("displays HTML on the configured surface renderer", async () => {
		process.env.CLARA_SURFACE_URL = "http://surface.local/display"
		const fetchMock = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => new Response(JSON.stringify({
			ok: true,
			epaper: { ok: true },
		}), { status: 200 }))
		vi.stubGlobal("fetch", fetchMock)

		const result = asToolResult(await tool("display_surface").execute({
			html: "<h1>Hello</h1>",
		}))

		expect(fetchMock).toHaveBeenCalledWith("http://surface.local/display", expect.objectContaining({
			method: "POST",
			body: JSON.stringify({ body: "<h1>Hello</h1>" }),
		}))
		expect(result.ok).toBe(true)
		expect(result.text).toBe("Displayed.")
		expect(result.data).toEqual({ ok: true, epaper: { ok: true } })
	})

	it("requires non-empty HTML", async () => {
		await expect(tool("display_surface").execute({
			html: " ",
		})).rejects.toThrow(/html is required/)
	})
})

function tool(name: string) {
	const found = surfaceTools.find((candidate) => candidate.name === name)
	if (!found) throw new Error(`${name} tool missing`)
	return found
}

function asToolResult(result: string | ToolResult): ToolResult {
	if (typeof result === "string") throw new Error(`expected structured result, got: ${result}`)
	return result
}
