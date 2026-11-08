import { afterEach, expect, it, vi } from "vitest"
import { contextProvider } from "./context-providers"

const pool = vi.hoisted(() => ({ query: vi.fn(), async: vi.fn() }))
vi.mock("$lib/server/integrations/mcp-engine", () => ({
	mcpQuery: pool.query,
	mcpQueryAsync: pool.async,
	mcpGenerationIds: () => new Set(),
}))
afterEach(() => vi.resetAllMocks())

it("passes the native owner's selected generation and stable lease identity to the existing pool", async () => {
	const fields = { id: "original-invocation:mcp:0", generation: "selected-generation" }
	pool.query.mockReturnValue({ retained: true })
	await expect(contextProvider({ provider: "mcp-pool", operation: "retain-generation", fields })).resolves.toEqual({
		retained: true,
	})
	expect(pool.query).toHaveBeenCalledExactlyOnceWith("retain-generation", fields)
	expect(pool.async).not.toHaveBeenCalled()
})

it("releases the same selected lease through the existing asynchronous pool owner", async () => {
	const fields = { id: "original-invocation:mcp:0" }
	const abort = new AbortController()
	await contextProvider({ provider: "mcp-pool", operation: "release", fields }, abort.signal)
	expect(pool.async).toHaveBeenCalledExactlyOnceWith("release", fields, abort.signal)
	expect(pool.query).not.toHaveBeenCalled()
})
