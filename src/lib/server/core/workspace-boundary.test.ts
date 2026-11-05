import { beforeEach, expect, it, vi } from "vitest"

const query = vi.hoisted(() => vi.fn<(request: Record<string, unknown>) => Record<string, unknown>>())
vi.mock("./domain-client.ts", () => ({ domainQuery: query }))
import { expandPath, expandPaths, expandSettings } from "./workspace.ts"
import type { Settings } from "$lib/types/settings"

beforeEach(() => query.mockReset())

it("keeps undefined and special-number values around native string expansion", () => {
	query.mockReturnValueOnce({ result: { path: "/clara/file", nested: [null], number: NaN } })
	expect(expandPaths({ path: "@/file", missing: undefined, nested: [undefined], number: NaN })).toEqual({
		path: "/clara/file",
		missing: undefined,
		nested: [undefined],
		number: NaN,
	})
})

it("supplies each requested cwd in order without serializing an execution closure", () => {
	const inputs: Record<string, unknown>[] = []
	query.mockImplementation((request) => {
		inputs.push(structuredClone(request))
		return inputs.length < 3 ? { cwd: "named" } : { result: "/first/a /second/b" }
	})
	const resolver = vi.fn<(id: string) => string>().mockReturnValueOnce("/first").mockReturnValueOnce("/second")
	expect(expandPath('Playbook_CWD("named")/a Playbook_CWD("named")/b', { playbookCwdResolver: resolver })).toBe(
		"/first/a /second/b",
	)
	expect(resolver.mock.calls).toEqual([["named"], ["named"]])
	expect(inputs.map((input) => input.resolved)).toEqual([[], ["/first"], ["/first", "/second"]])
	for (const input of inputs) expect(input.context).not.toHaveProperty("playbookCwdResolver")
})

it("keeps the native workspace default while restoring other undefined fields", () => {
	query.mockReturnValueOnce({ result: { workspace: "/clara/users/user-1", mcpServers: [] } })
	const input = { workspace: undefined, mcpServers: [], defaultModel: undefined } as unknown as Settings
	expect(expandSettings(input)).toEqual({ workspace: "/clara/users/user-1", mcpServers: [], defaultModel: undefined })
})
