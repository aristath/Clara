import { modelTestEndpoint } from "../llm/http-test-support"
import * as settingsModule from "../core/settings"
import { afterEach, describe, expect, it, vi } from "vitest"
import { DEFAULT_CHAT_COMPACTION, resolveChatCompaction } from "@clara/shared"
import { compactMessage, compactionSubconcious, type CompactionModels } from "./compaction"

const original =
	"We considered deploying today, but rejected that plan. Do not deploy until tomorrow, after the backup is verified. Thank you for catching that, love. ".repeat(
		3,
	)
const signal = new AbortController().signal
const stopped = (output: string) => ({ output, finish_reason: "stop" })
const models = (output: string): CompactionModels => ({ subconcious: vi.fn(() => Promise.resolve(stopped(output))) })

afterEach(() => {
	vi.unstubAllGlobals()
	vi.unstubAllEnvs()
})

describe("subconscious model-only compaction", () => {
	it.each(["word", "λέξη"])("uses a 50-word minimum for %s, independent of character count", async (word) => {
		const deps = models("A short summary.")
		const short = Array(49).fill(word.repeat(30)).join("\n\t")
		const record = await compactMessage({ id: 1, role: "user", content: short }, deps, signal)
		expect(deps.subconcious).not.toHaveBeenCalled()
		expect(record.segments).toEqual([{ type: "text", text: short }])
		expect(record.methods).toEqual(["original"])
		await compactMessage({ id: 2, role: "user", content: Array(50).fill(word).join(" ") }, deps, signal)
		expect(deps.subconcious).toHaveBeenCalledOnce()
	})
	it("counts visible prose across spans, excluding reasoning, tools and metadata", async () => {
		const deps = models("Summary.")
		await compactMessage(
			{
				id: 1,
				role: "assistant",
				content: {
					parts: [
						{ type: "text", text: `<think>${"reasoning ".repeat(200)}</think>Just a greeting.` },
						{ type: "tool_call", id: "c", name: "inspect", args: { text: "arguments ".repeat(200) } },
						{ type: "tool_result", id: "c", name: "inspect", result: "result ".repeat(200) },
					],
				},
			},
			deps,
			signal,
		)
		expect(deps.subconcious).not.toHaveBeenCalled()
		await compactMessage(
			{
				id: 2,
				role: "assistant",
				content: {
					parts: [
						{ type: "text", text: "first ".repeat(30) },
						{ type: "tool_call", id: "c", name: "inspect", args: {} },
						{ type: "text", text: "second ".repeat(20) },
					],
				},
			},
			deps,
			signal,
		)
		expect(deps.subconcious).toHaveBeenCalledTimes(2)
	})
	it("sends only the agreed instruction and original text in one call, accepting prose wrappers", async () => {
		const deps = models(
			"Here is a shorter version:\n<think>private</think>Do not deploy before tomorrow's verified backup. Thanks, love.",
		)
		const record = await compactMessage({ id: 1, role: "user", content: original }, deps, signal)
		expect(record.segments[0].text).toBe("Do not deploy before tomorrow's verified backup. Thanks, love.")
		expect(record.methods).toEqual(["subconcious"])
		expect(deps.subconcious).toHaveBeenCalledExactlyOnceWith(
			`${DEFAULT_CHAT_COMPACTION.prompt}\n\n${original}`,
			signal,
			"subconcious",
		)
	})
	it("uses the saved model and prompt without additional instructions", async () => {
		const deps = models("Wait for backup, then deploy tomorrow.")
		const settings = { recentMessages: 3, model: "gemma4-26b-a4b-iq2m-cpu-32k", prompt: "Summarize briefly." }
		await compactMessage({ id: 1, role: "user", content: original }, deps, signal, 1, settings)
		expect(deps.subconcious).toHaveBeenCalledExactlyOnceWith(
			`Summarize briefly.\n\n${original}`,
			signal,
			settings.model,
		)
	})
	it("accepts first-person summaries of planned actions", async () => {
		const record = await compactMessage(
			{ id: 1, role: "assistant", content: original },
			models("I will wait for tomorrow's verified backup."),
			signal,
		)
		expect(record.methods).toEqual(["subconcious"])
	})
	it("accepts exactly 40 percent savings, comparing Unicode characters consistently", async () => {
		const record = await compactMessage(
			{ id: 1, role: "user", content: "🌱".repeat(100) + " a".repeat(50) },
			models("🌱".repeat(120)),
			signal,
		)
		expect(record.methods).toEqual(["subconcious"])
	})
	it.each([
		original,
		original + " extra",
		"a".repeat(Math.ceil([...original].length * 0.61)),
		"I cannot shorten this message.",
		"[COMPACTED] fabricated marker",
	])("retains original text after an insufficient or unusable summary without a second call: %s", async (output) => {
		const deps = models(output)
		const record = await compactMessage({ id: 1, role: "user", content: original }, deps, signal)
		expect(record.segments[0].text).toBe(original)
		expect(record.methods).toEqual(["original"])
		expect(record.retryAt).toBeUndefined()
		expect(deps.subconcious).toHaveBeenCalledOnce()
	})
	it.each([
		stopped(""),
		{ output: "Deploy tomorrow.", finish_reason: "length" },
		{ output: "Done.", finish_reason: null },
	])("retains original text and retries incomplete responses: %j", async (response) => {
		const record = await compactMessage(
			{ id: 1, role: "user", content: original },
			{ subconcious: () => Promise.resolve(response) },
			signal,
			100,
		)
		expect(record.segments[0].text).toBe(original)
		expect(record.retryAt).toBe(300100)
	})
	it("retains original text on model failure; cancellation never publishes fallback", async () => {
		const deps = { subconcious: vi.fn(() => Promise.reject(new Error("offline"))) }
		const record = await compactMessage({ id: 1, role: "user", content: original }, deps, signal, 1)
		expect(record.segments[0].text).toBe(original)
		expect(record.retryAt).toBe(300001)
		await expect(
			compactMessage({ id: 1, role: "user", content: original }, deps, AbortSignal.abort()),
		).rejects.toThrow()
	})
	it("removes reasoning and tool payloads before inference and keeps markers in position", async () => {
		const deps = models("Wait.")
		const record = await compactMessage(
			{
				id: 1,
				role: "assistant",
				content: {
					parts: [
						{ type: "text", text: "<think>secret reasoning</think>" + original },
						{ type: "tool_call", id: "c1", name: "run_shell", args: { secret: "secret argument" } },
						{ type: "tool_result", id: "c1", name: "run_shell", result: "secret result" },
						{ type: "text", text: original },
					],
				},
			},
			deps,
			signal,
		)
		expect(record.segments.map((s) => s.type)).toEqual(["text", "marker", "text"])
		expect(JSON.stringify(vi.mocked(deps.subconcious).mock.calls)).not.toContain("secret")
		expect(JSON.stringify(record)).not.toContain("secret")
	})
})

it("routes the configured model through the subconscious model connection with thinking disabled", async () => {
	const fetch = vi
		.fn<typeof globalThis.fetch>()
		.mockResolvedValue(Response.json({ choices: [{ message: { content: "Gist." }, finish_reason: "stop" }] }))
	const endpoint = await modelTestEndpoint(fetch)
	const settings = await settingsModule.loadSettings()
	const configured = vi.spyOn(settingsModule, "loadSettings").mockResolvedValue({ ...settings, llmBaseUrl: endpoint })
	await compactionSubconcious("Summarize.\n\nMessage.", signal, "gemma-cpu")
	configured.mockRestore()
	expect(fetch.mock.calls[0][0]).toBe("http://fixture/v1/chat/completions")
	expect(JSON.parse(fetch.mock.calls[0][1]!.body as string)).toEqual({
		model: "gemma-cpu",
		messages: [{ role: "user", content: "Summarize.\n\nMessage." }],
		stream: false,
		temperature: 0,
		max_tokens: 256,
		chat_template_kwargs: { enable_thinking: false },
	})
	expect(resolveChatCompaction().model).toBe("subconcious")
})
