import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { avatarTools } from "./avatar"
import type { ToolResult } from "./types"

const originalEnv = {
	baseUrl: process.env.CLARA_AVATAR_BASE_URL,
	token: process.env.CLARA_AVATAR_TOKEN,
	timeoutMs: process.env.CLARA_AVATAR_TIMEOUT_MS,
}

beforeEach(() => {
	delete process.env.CLARA_AVATAR_BASE_URL
	delete process.env.CLARA_AVATAR_TOKEN
	delete process.env.CLARA_AVATAR_TIMEOUT_MS
})

afterEach(() => {
	restoreEnv("CLARA_AVATAR_BASE_URL", originalEnv.baseUrl)
	restoreEnv("CLARA_AVATAR_TOKEN", originalEnv.token)
	restoreEnv("CLARA_AVATAR_TIMEOUT_MS", originalEnv.timeoutMs)
	vi.unstubAllGlobals()
})

describe("avatar tools", () => {
	it("lists expressions from the live avatar service", async () => {
		const fetchMock = vi.fn(
			(_url: string | URL | Request, _init?: RequestInit) =>
				new Response(
					JSON.stringify({
						idle: "Neutral resting expression.",
						happy: "Use for warmth and delight.",
					}),
					{ status: 200 },
				),
		)
		vi.stubGlobal("fetch", fetchMock)

		const result = asToolResult(await tool("avatar_list_expressions").execute({}))

		expect(fetchMock).toHaveBeenCalledWith(
			"http://127.0.0.1:2747/expressions",
			expect.objectContaining({
				method: "GET",
			}),
		)
		expect(result.ok).toBe(true)
		expect(result.text).toContain("Available avatar expressions (2)")
		expect(result.text).toContain("- happy: Use for warmth and delight.")
		expect(result.data).toMatchObject({
			count: 2,
			expressions: {
				idle: "Neutral resting expression.",
				happy: "Use for warmth and delight.",
			},
		})
	})

	it("sets an expression and forwards the optional control token", async () => {
		process.env.CLARA_AVATAR_BASE_URL = "http://avatar.local:2747/"
		process.env.CLARA_AVATAR_TOKEN = "secret-token"
		const fetchMock = vi.fn(
			(_url: string | URL | Request, _init?: RequestInit) =>
				new Response(
					JSON.stringify({
						ok: true,
						expression: "working",
						value: [0.2, 0.8],
						revision: 7,
					}),
					{ status: 200 },
				),
		)
		vi.stubGlobal("fetch", fetchMock)

		const result = asToolResult(
			await tool("avatar_set_expression").execute({
				expression: "working",
				value: [0.8, 0.2],
			}),
		)
		const [, init] = fetchMock.mock.calls[0] as [string, RequestInit]
		const headers = init?.headers as Headers

		expect(fetchMock).toHaveBeenCalledWith(
			"http://avatar.local:2747/expression",
			expect.objectContaining({
				method: "POST",
				body: JSON.stringify({ expression: "working", value: [0.2, 0.8] }),
			}),
		)
		expect(headers.get("authorization")).toBe("Bearer secret-token")
		expect(headers.get("content-type")).toBe("application/json")
		expect(result.ok).toBe(true)
		expect(result.text).toContain("Avatar expression set to working")
		expect(result.data).toEqual({
			expression: "working",
			value: [0.2, 0.8],
			revision: 7,
		})
	})

	it("rejects expression values outside the avatar API range", async () => {
		await expect(
			tool("avatar_set_expression").execute({
				expression: "happy",
				value: 1.2,
			}),
		).rejects.toThrow(/value must be a number from 0 to 1/)
	})

	it("returns avatar service errors with the service detail", async () => {
		const fetchMock = vi.fn(
			(_url: string | URL | Request, _init?: RequestInit) =>
				new Response(
					JSON.stringify({
						error: "Unknown expression: nope",
					}),
					{ status: 400 },
				),
		)
		vi.stubGlobal("fetch", fetchMock)

		await expect(
			tool("avatar_set_expression").execute({
				expression: "nope",
				value: 0.5,
			}),
		).rejects.toThrow(/HTTP 400: Unknown expression: nope/)
	})
})

function tool(name: string) {
	const found = avatarTools.find((candidate) => candidate.name === name)
	if (!found) throw new Error(`${name} tool missing`)
	return found
}

function asToolResult(result: string | ToolResult): ToolResult {
	if (typeof result === "string") throw new Error(`expected structured result, got: ${result}`)
	return result
}

function restoreEnv(key: string, value: string | undefined) {
	if (value === undefined) {
		delete process.env[key]
		return
	}
	process.env[key] = value
}
