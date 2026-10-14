import { afterEach, expect, it, vi } from "vitest"
import { callBuiltinTool, getBuiltinToolCatalog, getBuiltinToolDefinitions } from "./registry"
import { executionResources, resolveExecutionMode } from "./execution-policy"
import { releaseSlmForMedia } from "../integrations/slm"

afterEach(() => {
	vi.unstubAllGlobals()
	vi.unstubAllEnvs()
})

const answer = {
	model: "qwen3.5-2b-mtp",
	output: { accept: true },
	usage: { prompt_tokens: 30, completion_tokens: 6 },
	elapsed_ms: 120,
}

it("exposes a described synchronous tool using the shared media resource", () => {
	const definition = getBuiltinToolDefinitions().find(
		(tool) => tool.type === "function" && tool.function.name === "call_slm",
	)
	expect(definition?.type === "function" && definition.function.description).toContain("Stateless")
	expect(getBuiltinToolCatalog().find((tool) => tool.name === "call_slm")?.category).toBe("Models")
	expect(resolveExecutionMode("call_slm", {}, {})).toBe("wait")
	expect(executionResources("call_slm", {}, "one")).toEqual(executionResources("generate_image", {}, "two"))
})

it("calls only the dedicated backend with normalized arguments and parsed output", async () => {
	const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(Response.json(answer))
	vi.stubGlobal("fetch", fetch)
	vi.stubEnv("SLM_BASE_URL", "http://127.0.0.1:18897/")
	const schema = {
		type: "object",
		required: ["accept"],
		properties: { accept: { type: "boolean" } },
		additionalProperties: false,
	}
	const result = await callBuiltinTool("call_slm", {
		prompt: "Check this evidence",
		max_tokens: "64",
		temperature: "0",
		json_schema: schema,
	})
	expect(result).toMatchObject({ ok: true, data: answer })
	expect(fetch).toHaveBeenCalledOnce()
	const [url, request] = fetch.mock.calls[0]
	expect(url).toBe("http://127.0.0.1:18897/generate")
	expect(JSON.parse(request!.body as string)).toEqual({
		prompt: "Check this evidence",
		max_tokens: 64,
		temperature: 0,
		output_type: "json",
		json_schema: schema,
	})
	expect(JSON.parse(request!.body as string)).not.toHaveProperty("tools")
})

it("supports plain text decisions", async () => {
	vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({ ...answer, output: "ACCEPT" })))
	expect(await callBuiltinTool("call_slm", { prompt: "Reply ACCEPT", output_type: "text" })).toMatchObject({
		data: { output: "ACCEPT" },
	})
})

it.each([
	{ prompt: " " },
	{ prompt: "x", max_tokens: 0 },
	{ prompt: "x", max_tokens: 1.5 },
	{ prompt: "x", temperature: -1 },
	{ prompt: "x", temperature: Infinity },
	{ prompt: "x", output_type: "yaml" },
	{ prompt: "x", output_type: "text", json_schema: {} },
	{ prompt: "x", json_schema: [] },
	{ prompt: "x", json_schema: { description: "x".repeat(16001) } },
	{ prompt: "x".repeat(48001) },
	{ prompt: "x", system_prompt: "x".repeat(8001) },
])("rejects invalid input before inference", async (args) => {
	const fetch = vi.fn()
	vi.stubGlobal("fetch", fetch)
	await expect(callBuiltinTool("call_slm", args)).rejects.toThrow()
	expect(fetch).not.toHaveBeenCalled()
})

it.each([409, 422, 502])("reports HTTP %s without retrying or inventing a decision", async (status) => {
	const fetch = vi.fn().mockResolvedValue(Response.json({ detail: "failed" }, { status }))
	vi.stubGlobal("fetch", fetch)
	await expect(callBuiltinTool("call_slm", { prompt: "judge" })).rejects.toThrow(
		status === 409 ? /busy/ : new RegExp(String(status)),
	)
	expect(fetch).toHaveBeenCalledOnce()
})

it.each([
	{ ...answer, model: "main-model" },
	{ ...answer, output: '{"accept":true}' },
	{ ...answer, output: [] },
	{ ...answer, usage: { prompt_tokens: -1, completion_tokens: 5 } },
	{ ...answer, usage: { prompt_tokens: 1, completion_tokens: 0 } },
	{ ...answer, elapsed_ms: null },
])("rejects malformed backend success responses", async (value) => {
	vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json(value)))
	await expect(callBuiltinTool("call_slm", { prompt: "judge" })).rejects.toThrow(/Invalid SLM response/)
})

it("does not start a cancelled call and forwards cancellation during inference", async () => {
	const fetch = vi.fn().mockImplementation(
		(_url: string, options: RequestInit) =>
			new Promise((_resolve, reject) => {
				options.signal!.addEventListener("abort", () => reject(new Error("cancelled during inference")), {
					once: true,
				})
			}),
	)
	vi.stubGlobal("fetch", fetch)
	const cancelled = new AbortController()
	cancelled.abort(new Error("cancelled"))
	await expect(callBuiltinTool("call_slm", { prompt: "judge" }, { signal: cancelled.signal })).rejects.toThrow(
		"cancelled",
	)
	expect(fetch).not.toHaveBeenCalled()
	const controller = new AbortController()
	const pending = callBuiltinTool("call_slm", { prompt: "judge" }, { signal: controller.signal })
	controller.abort(new Error("cancelled during inference"))
	await expect(pending).rejects.toThrow("cancelled during inference")
})

it("bounds response bodies", async () => {
	vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("x".repeat(262145))))
	await expect(callBuiltinTool("call_slm", { prompt: "judge" })).rejects.toThrow(/exceeds/)
})

it("releases idle judge residency before media and rejects an unconfirmed handoff", async () => {
	vi.stubEnv("SLM_BASE_URL", "http://127.0.0.1:8897")
	const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(Response.json({ resident: false }))
	vi.stubGlobal("fetch", fetch)
	await releaseSlmForMedia()
	expect(fetch).toHaveBeenCalledWith("http://127.0.0.1:8897/release", expect.objectContaining({ method: "POST" }))
	fetch.mockResolvedValueOnce(Response.json({ resident: true }))
	await expect(releaseSlmForMedia()).rejects.toThrow(/confirm GPU release/)
	fetch.mockResolvedValueOnce(new Response(null, { status: 409 }))
	await expect(releaseSlmForMedia()).rejects.toThrow(/409/)
})
