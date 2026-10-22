import { afterEach, expect, it, vi } from "vitest"
import { callBuiltinTool, getBuiltinToolCatalog, getBuiltinToolDefinitions } from "./registry"
import { executionResources, resolveExecutionMode } from "./execution-policy"
import { releaseGpuForMedia } from "../integrations/subconcious"

vi.mock("../core/settings", async (original) => ({
	...(await original<typeof import("../core/settings")>()),
	loadSettings: vi.fn(() => Promise.resolve({ llmBaseUrl: "http://router.test/v1", llmApiKey: "test-key" })),
}))

afterEach(() => {
	vi.unstubAllGlobals()
	vi.unstubAllEnvs()
})

function answer(output: string | null = "These paragraphs describe the same event.", model = "qwen3.5-2b-mtp") {
	return {
		model,
		choices: [{ message: { content: output }, finish_reason: "stop" }],
		usage: { prompt_tokens: 30, completion_tokens: 6 },
	}
}

it("exposes a model-independent alias tool without assuming its GPU", () => {
	const definition = getBuiltinToolDefinitions().find(
		(tool) => tool.type === "function" && tool.function.name === "call_subconcious",
	)
	expect(definition?.type === "function" && definition.function.description).toContain("subconcious alias")
	expect(getBuiltinToolCatalog().find((tool) => tool.name === "call_subconcious")?.category).toBe("Models")
	expect(resolveExecutionMode("call_subconcious", {}, {})).toBe("wait")
	expect(executionResources("call_subconcious", {}, "one")).toEqual([])
})

it("uses OpenAI chat completions and the alias with normalized caller controls", async () => {
	const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(Response.json(answer()))
	vi.stubGlobal("fetch", fetch)
	vi.stubEnv("SUBCONCIOUS_BASE_URL", "http://127.0.0.1:18080/v1/")
	vi.stubEnv("SUBCONCIOUS_API_KEY", "subconcious-test-key")
	expect(
		await callBuiltinTool("call_subconcious", {
			prompt: "Write a poem",
			system_prompt: "Answer in Greek",
			max_tokens: "8192",
			temperature: "0.7",
			thinking: "true",
		}),
	).toMatchObject({ ok: true, data: { model: "qwen3.5-2b-mtp" } })
	const [url, request] = fetch.mock.calls[0]
	expect(url).toBe("http://127.0.0.1:18080/v1/chat/completions")
	expect(request?.headers).toMatchObject({ authorization: "Bearer subconcious-test-key" })
	expect(JSON.parse(request!.body as string)).toEqual({
		model: "subconcious",
		messages: [
			{ role: "system", content: "Answer in Greek" },
			{ role: "user", content: "Write a poem" },
		],
		stream: false,
		max_tokens: 8192,
		temperature: 0.7,
		chat_template_kwargs: { enable_thinking: true },
	})
})

it("accepts alias retargeting to a different model family without changing the caller", async () => {
	const fetch = vi
		.fn<typeof globalThis.fetch>()
		.mockResolvedValueOnce(Response.json(answer("First", "qwen-2b")))
		.mockResolvedValueOnce(Response.json(answer("Second", "gemma-new")))
	vi.stubGlobal("fetch", fetch)
	for (const model of ["qwen-2b", "gemma-new"]) {
		expect(await callBuiltinTool("call_subconcious", { prompt: "Compare these paragraphs" })).toMatchObject({
			data: { model },
		})
	}
	for (const [url, request] of fetch.mock.calls) {
		expect(url).toBe("http://router.test/v1/chat/completions")
		expect(JSON.parse(request!.body as string)).toEqual({
			model: "subconcious",
			messages: [{ role: "user", content: "Compare these paragraphs" }],
			stream: false,
		})
	}
})

it.each(["ordinary prose", "name,score\nAlex,7\n", '{"unfinished":', "[]", "", "  yes\n"])(
	"returns model text verbatim",
	async (output) => {
		vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json(answer(output))))
		expect(await callBuiltinTool("call_subconcious", { prompt: "Use my chosen format" })).toMatchObject({
			data: { output },
		})
	},
)

it("returns empty content, reasoning and partial output without requiring usage metadata", async () => {
	vi.stubGlobal(
		"fetch",
		vi.fn().mockResolvedValue(
			Response.json({
				model: "another-model",
				choices: [{ message: { content: null, reasoning: "Working it out" }, finish_reason: "length" }],
			}),
		),
	)
	expect(await callBuiltinTool("call_subconcious", { prompt: "Think", thinking: true })).toMatchObject({
		ok: true,
		data: { output: "", finish_reason: "length", reasoning: "Working it out" },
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
	await expect(callBuiltinTool("call_subconcious", args)).rejects.toThrow()
	expect(fetch).not.toHaveBeenCalled()
})

it.each([409, 422, 502])("reports HTTP %s without retrying", async (status) => {
	const fetch = vi.fn().mockResolvedValue(Response.json({ error: "failed" }, { status }))
	vi.stubGlobal("fetch", fetch)
	await expect(callBuiltinTool("call_subconcious", { prompt: "Hello" })).rejects.toThrow(String(status))
	expect(fetch).toHaveBeenCalledOnce()
})

it.each([{}, { choices: [] }, { choices: [{ message: { content: [] } }] }])(
	"reports malformed OpenAI transport responses",
	async (value) => {
		vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json(value)))
		await expect(callBuiltinTool("call_subconcious", { prompt: "Hello" })).rejects.toThrow(
			/Invalid subconscious model chat-completions response/,
		)
	},
)

it("does not start cancelled calls and forwards cancellation during inference", async () => {
	const fetch = vi
		.fn()
		.mockImplementation(
			(_url: string, options: RequestInit) =>
				new Promise((_resolve, reject) =>
					options.signal!.addEventListener("abort", () => reject(new Error("cancelled")), { once: true }),
				),
		)
	vi.stubGlobal("fetch", fetch)
	const cancelled = new AbortController()
	cancelled.abort(new Error("cancelled"))
	await expect(
		callBuiltinTool("call_subconcious", { prompt: "Hello" }, { signal: cancelled.signal }),
	).rejects.toThrow("cancelled")
	expect(fetch).not.toHaveBeenCalled()
	const controller = new AbortController()
	const pending = callBuiltinTool("call_subconcious", { prompt: "Hello" }, { signal: controller.signal })
	// Settings are resolved before the transport starts.
	await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce())
	controller.abort()
	await expect(pending).rejects.toThrow("cancelled")
})

it("preserves large prompts and answers with caller-controlled cancellation", async () => {
	const prompt = "word ".repeat(262000),
		output = "x".repeat(300000)
	const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(Response.json(answer(output)))
	vi.stubGlobal("fetch", fetch)
	const controller = new AbortController()
	expect(await callBuiltinTool("call_subconcious", { prompt }, { signal: controller.signal })).toMatchObject({
		data: { output },
	})
	const request = fetch.mock.calls[0][1]!
	expect(JSON.parse(request.body as string)).toMatchObject({
		messages: [{ role: "user", content: prompt }],
		model: "subconcious",
	})
	expect(request.signal).toBe(controller.signal)
})

it("requests configured idle GPU release and refuses to proceed when inference is active", async () => {
	const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(Response.json({ released: [] }))
	vi.stubGlobal("fetch", fetch)
	await releaseGpuForMedia()
	expect(fetch).not.toHaveBeenCalled()
	vi.stubEnv("INFERENCE_GPU_RELEASE_URL", "http://router.test/api/backends/sycl/release-idle")
	await releaseGpuForMedia()
	expect(fetch).toHaveBeenCalledWith(
		"http://router.test/api/backends/sycl/release-idle",
		expect.objectContaining({ method: "POST" }),
	)
	fetch.mockResolvedValueOnce(new Response(null, { status: 409 }))
	await expect(releaseGpuForMedia()).rejects.toThrow(/409/)
})
