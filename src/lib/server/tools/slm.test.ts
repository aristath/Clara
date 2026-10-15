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
	output: "These two paragraphs describe the same event.",
	finish_reason: "stop",
	usage: { prompt_tokens: 30, completion_tokens: 6 },
	elapsed_ms: 120,
}

it("exposes a described synchronous tool using the shared media resource", () => {
	const definition = getBuiltinToolDefinitions().find(
		(tool) => tool.type === "function" && tool.function.name === "call_slm",
	)
	expect(definition?.type === "function" && definition.function.description).toContain("text unchanged")
	expect(getBuiltinToolCatalog().find((tool) => tool.name === "call_slm")?.category).toBe("Models")
	expect(resolveExecutionMode("call_slm", {}, {})).toBe("wait")
	expect(executionResources("call_slm", {}, "one")).toEqual(executionResources("generate_image", {}, "two"))
})

it("forwards caller controls without adding task or format defaults", async () => {
	const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(Response.json(answer))
	vi.stubGlobal("fetch", fetch)
	vi.stubEnv("SLM_BASE_URL", "http://127.0.0.1:18897/")
	const result = await callBuiltinTool("call_slm", {
		prompt: "Write a poem",
		system_prompt: "Answer in Greek",
		max_tokens: "8192",
		temperature: "0.7",
		thinking: "true",
	})
	expect(result).toMatchObject({ ok: true, data: answer })
	expect(fetch).toHaveBeenCalledOnce()
	const [url, request] = fetch.mock.calls[0]
	expect(url).toBe("http://127.0.0.1:18897/generate")
	expect(JSON.parse(request!.body as string)).toEqual({
		prompt: "Write a poem",
		system_prompt: "Answer in Greek",
		max_tokens: 8192,
		temperature: 0.7,
		thinking: true,
	})
})

it.each(["ordinary prose", "name,score\nAlex,7\n", '{"unfinished":', "[]", "", "  yes\n"])(
	"returns model text verbatim, including incomplete JSON and whitespace",
	async (output) => {
		const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(Response.json({ ...answer, output }))
		vi.stubGlobal("fetch", fetch)
		expect(await callBuiltinTool("call_slm", { prompt: "Use whatever format I ask for" })).toMatchObject({
			data: { output },
		})
		expect(JSON.parse(fetch.mock.calls[0][1]!.body as string)).toEqual({ prompt: "Use whatever format I ask for" })
	},
)

it("returns partial output and reasoning instead of failing a token-limited call", async () => {
	vi.stubGlobal(
		"fetch",
		vi.fn().mockResolvedValue(
			Response.json({
				...answer,
				output: "partial",
				finish_reason: "length",
				reasoning: "Working it out",
				usage: { prompt_tokens: 10, completion_tokens: 0 },
			}),
		),
	)
	expect(await callBuiltinTool("call_slm", { prompt: "Think", thinking: true })).toMatchObject({
		ok: true,
		data: { output: "partial", finish_reason: "length", reasoning: "Working it out" },
	})
})

it.each([
	{ prompt: " " },
	{ prompt: "x", max_tokens: 0 },
	{ prompt: "x", max_tokens: 1.5 },
	{ prompt: "x", temperature: -1 },
	{ prompt: "x", temperature: Infinity },
	{ prompt: "x", thinking: "maybe" },
])("rejects invalid parameter types before inference", async (args) => {
	const fetch = vi.fn()
	vi.stubGlobal("fetch", fetch)
	await expect(callBuiltinTool("call_slm", args)).rejects.toThrow()
	expect(fetch).not.toHaveBeenCalled()
})

it.each([409, 422, 502])("reports HTTP %s without retrying", async (status) => {
	const fetch = vi.fn().mockResolvedValue(Response.json({ detail: "failed" }, { status }))
	vi.stubGlobal("fetch", fetch)
	await expect(callBuiltinTool("call_slm", { prompt: "judge" })).rejects.toThrow(
		status === 409 ? /busy/ : new RegExp(String(status)),
	)
	expect(fetch).toHaveBeenCalledOnce()
})

it.each([
	{ ...answer, model: "main-model" },
	{ ...answer, output: { accept: true } },
	{ ...answer, output: [] },
	{ ...answer, usage: { prompt_tokens: -1, completion_tokens: 5 } },
	{ ...answer, usage: { prompt_tokens: 1, completion_tokens: -1 } },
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

it("preserves large prompts and answers without imposing an inference deadline", async () => {
	const prompt = "word ".repeat(262000)
	const output = "x".repeat(300000)
	const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(Response.json({ ...answer, output }))
	vi.stubGlobal("fetch", fetch)
	const controller = new AbortController()
	expect(await callBuiltinTool("call_slm", { prompt }, { signal: controller.signal })).toMatchObject({
		data: { output },
	})
	const request = fetch.mock.calls[0][1]!
	expect(JSON.parse(request.body as string)).toEqual({ prompt })
	expect(request.signal).toBe(controller.signal)
})

it("releases idle model residency before media and rejects an unconfirmed handoff", async () => {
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
