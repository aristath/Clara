import { modelTestEndpoint } from "../llm/http-test-support"
import runtime from "../core/runtime-config"
const originalReleaseUrl = runtime.services.inferenceGpuReleaseUrl
import { afterEach, expect, it, vi } from "vitest"
import { callSubconcious, releaseGpuForMedia } from "./subconcious"
const fixture = vi.hoisted(() => ({ baseURL: "" }))
vi.mock("../core/settings", () => ({
	loadSettings: () => Promise.resolve({ llmBaseUrl: fixture.baseURL, llmApiKey: "test-key" }),
}))
afterEach(() => {
	runtime.services.inferenceGpuReleaseUrl = originalReleaseUrl
	vi.unstubAllGlobals()
	vi.unstubAllEnvs()
})
it("keeps mechanical inference bare with explicit caller controls, independent of Clara's private sessions", async () => {
	const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(
		Response.json({
			model: "cpu-model",
			choices: [{ message: { content: "A gist", reasoning: "Reasoning" }, finish_reason: "length" }],
		}),
	)
	fixture.baseURL = await modelTestEndpoint(fetch)
	const result = await callSubconcious({
		prompt: "Summarize this",
		model: "chosen",
		system_prompt: "Mechanical task",
		thinking: false,
		max_tokens: 256,
		temperature: 0,
	})
	expect(result).toMatchObject({
		model: "cpu-model",
		output: "A gist",
		reasoning: "Reasoning",
		finish_reason: "length",
	})
	expect(JSON.parse(fetch.mock.calls[0][1]!.body as string)).toEqual({
		model: "chosen",
		messages: [
			{ role: "system", content: "Mechanical task" },
			{ role: "user", content: "Summarize this" },
		],
		stream: false,
		max_tokens: 256,
		temperature: 0,
		chat_template_kwargs: { enable_thinking: false },
	})
})
it.each(["prose", "name,score\nAlex,7", '{"unfinished":', "", "x".repeat(300000)])(
	"preserves raw text output",
	async (output) => {
		fixture.baseURL = await modelTestEndpoint(
			vi
				.fn()
				.mockResolvedValue(
					Response.json({ choices: [{ message: { content: output }, finish_reason: "stop" }] }),
				),
		)
		expect((await callSubconcious({ prompt: "Task" })).output).toBe(output)
	},
)
it.each([409, 422, 502])("reports HTTP %i without retrying", async (status) => {
	const fetch = vi.fn().mockResolvedValue(new Response("failed", { status }))
	fixture.baseURL = await modelTestEndpoint(fetch)
	await expect(callSubconcious({ prompt: "Task" })).rejects.toThrow(String(status))
	expect(fetch).toHaveBeenCalledOnce()
})
it("does not start cancelled work and forwards cancellation during inference", async () => {
	const fetch = vi
		.fn()
		.mockImplementation(
			(_url: string, options: RequestInit) =>
				new Promise((_resolve, reject) =>
					options.signal!.addEventListener("abort", () => reject(new Error("cancelled")), { once: true }),
				),
		)
	fixture.baseURL = await modelTestEndpoint(fetch)
	const stopped = AbortSignal.abort(new Error("cancelled"))
	await expect(callSubconcious({ prompt: "Task" }, stopped)).rejects.toThrow("cancelled")
	expect(fetch).not.toHaveBeenCalled()
	const controller = new AbortController()
	const pending = callSubconcious({ prompt: "Task" }, controller.signal)
	await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce())
	controller.abort(new Error("cancelled"))
	await expect(pending).rejects.toThrow("cancelled")
})
it("requests only the configured idle GPU release endpoint", async () => {
	const fetch = vi.fn().mockResolvedValue(Response.json({ released: [] }))
	vi.stubGlobal("fetch", fetch)
	runtime.services.inferenceGpuReleaseUrl = ""
	await releaseGpuForMedia()
	expect(fetch).not.toHaveBeenCalled()
	runtime.services.inferenceGpuReleaseUrl = "http://router.test/release-idle"
	await releaseGpuForMedia()
	expect(fetch).toHaveBeenCalledOnce()
	fetch.mockResolvedValueOnce(new Response(null, { status: 409 }))
	await expect(releaseGpuForMedia()).rejects.toThrow(/409/)
})
