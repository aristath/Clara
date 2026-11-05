import { beforeEach, expect, it, vi } from "vitest"

const query = vi.hoisted(() => vi.fn<(request: Record<string, unknown>) => Promise<Record<string, unknown>>>())
vi.mock("./domain-client.ts", () => ({ domainQueryAsync: query, domainQuery: vi.fn() }))
import { executeDomainTool } from "./domain-tools.ts"

beforeEach(() => query.mockReset())

it("supplies JavaScript toJSON output only when Go requests the representation", async () => {
	const toJSON = vi.fn(() => ({ saved: "representation" }))
	const result = { ok: true, text: "saved", data: {} }
	query.mockResolvedValueOnce({ json: true }).mockResolvedValueOnce({ result })
	expect(await executeDomainTool("scratchpad_json_write", { path: "state.json", value: { toJSON } })).toEqual(result)
	expect(toJSON).toHaveBeenCalledTimes(1)
	expect(query.mock.calls[1][0]).toMatchObject({ json: '{"saved":"representation"}' })
	query.mockReset()
	query.mockResolvedValueOnce({ json: true }).mockResolvedValueOnce({ result })
	await executeDomainTool("scratchpad_json_write", { path: "state.json" })
	expect(query.mock.calls[1][0]).toMatchObject({ json: "undefined" })
})

it("keeps validation ahead of JSON conversion and projects JavaScript syntax errors", async () => {
	const toJSON = vi.fn(() => {
		throw new Error("should not serialize invalid input")
	})
	query.mockResolvedValueOnce({ error: "path is required" })
	await expect(executeDomainTool("scratchpad_json_write", { path: "", value: { toJSON } })).rejects.toThrow(
		"path is required",
	)
	expect(toJSON).not.toHaveBeenCalled()
	query.mockResolvedValueOnce({ syntax: "{damaged" })
	await expect(executeDomainTool("scratchpad_json_read", { path: "state.json" })).rejects.toBeInstanceOf(SyntaxError)
})

it("returns the existing date and locale codec to Go without changing its retained presence write", async () => {
	const codec = {
		domain: "presence",
		op: "write",
		guard: { path: "/original", id: "inode" },
		invocationId: "stable",
		text: "hello",
	}
	query
		.mockResolvedValueOnce({ dates: ["2026/11/05", "2026-11-04"], codec })
		.mockResolvedValueOnce({ result: { ok: true, text: "saved", data: {} } })
	await executeDomainTool("presence_write", { text: "hello" }, { invocationId: "stable" })
	expect(query.mock.calls[1][0]).toMatchObject({
		pending: {
			...codec,
			dates: {
				"2026/11/05": { at: Date.parse("2026/11/05") },
				"2026-11-04": { at: Date.parse("2026-11-04") },
			},
		},
	})
})
