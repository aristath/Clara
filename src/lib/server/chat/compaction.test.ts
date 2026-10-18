import { describe, expect, it, vi } from "vitest"
import { affirmativeMeaning, compactMessage, type CompactionModels } from "./compaction"

const original =
	"We considered deploying today, but we rejected that plan. Do not deploy until tomorrow, after the backup is verified. Thank you for catching that, love."
const signal = new AbortController().signal
function models(
	outputs: { output: string; finish_reason: string }[],
	draft = "Do not deploy until tomorrow after backup verification. Thank you, love.",
): CompactionModels {
	return { compress: vi.fn(() => Promise.resolve(draft)), slm: vi.fn(() => Promise.resolve(outputs.shift()!)) }
}
const stopped = (output: string) => ({ output, finish_reason: "stop" })

describe("combined compaction acceptance", () => {
	it("gives the original and draft to the SLM and accepts substantial savings, including prose wrappers", async () => {
		const deps = models([
			stopped(
				"Here is a shorter version:\n<think>private</think>Do not deploy before tomorrow's verified backup. Thanks, love.",
			),
		])
		const result = await compactMessage({ id: 1, role: "user", content: original }, deps, signal)
		expect(result.segments[0].text).toBe("Do not deploy before tomorrow's verified backup. Thanks, love.")
		expect(result.methods).toEqual(["llmlingua+slm"])
		expect(deps.slm).toHaveBeenCalledWith(expect.stringContaining(`Original message:\n${original}`), signal)
		expect(deps.slm).toHaveBeenCalledWith(
			expect.stringContaining(
				"Make the shortened message even shorter while preserving the meaning of the original message.",
			),
			signal,
		)
		expect(deps.slm).toHaveBeenCalledOnce()
	})
	it("compares with the original, accepting a candidate longer than the draft", async () => {
		const result = await compactMessage(
			{ id: 1, role: "user", content: "a".repeat(100) },
			models([stopped("b".repeat(60))], "draft"),
			signal,
		)
		expect(result.methods).toEqual(["llmlingua+slm"])
	})
	it.each([original + " extra", "a".repeat(110), "I cannot shorten this message.", ""])(
		"verifies the deletion draft after an unusable result: %s",
		async (output) => {
			const deps = models([stopped(output), stopped("Yes, both messages carry the same meaning.")])
			const result = await compactMessage({ id: 1, role: "user", content: original }, deps, signal)
			expect(result.methods).toEqual(["llmlingua-verified"])
			expect(deps.slm).toHaveBeenCalledTimes(2)
		},
	)
	it.each(["No, it drops a condition.", "Yes, but it loses the warmth.", "Unclear."])(
		"keeps the original on rejection or uncertainty: %s",
		async (verdict) => {
			const result = await compactMessage(
				{ id: 1, role: "user", content: original },
				models([stopped(original), stopped(verdict)]),
				signal,
			)
			expect(result.segments[0].text).toBe(original)
			expect(result.methods).toEqual(["original"])
			expect(result.retryAt).toBeUndefined()
		},
	)
	it("rejects truncated candidates and verdicts, keeping the source and scheduling retry", async () => {
		const deps = models([
			{ output: "Deploy tomorrow.", finish_reason: "length" },
			{ output: "Yes", finish_reason: "length" },
		])
		const result = await compactMessage({ id: 1, role: "user", content: original }, deps, signal, 100)
		expect(result.segments[0].text).toBe(original)
		expect(result.retryAt).toBe(300100)
	})
	it("retains originals on unavailable models; cancellation never publishes a fallback", async () => {
		const deps: CompactionModels = {
			compress: vi.fn(() => Promise.reject(new Error("offline"))),
			slm: vi.fn(),
		}
		const result = await compactMessage({ id: 1, role: "user", content: original }, deps, signal, 1)
		expect(result.segments[0].text).toBe(original)
		expect(result.retryAt).toBe(300001)
		expect(deps.slm).not.toHaveBeenCalled()
		await expect(
			compactMessage({ id: 1, role: "user", content: original }, deps, AbortSignal.abort()),
		).rejects.toThrow()
	})
	it("never sends removed tool or reasoning payloads to either model and preserves their positions", async () => {
		const deps = models([stopped("Wait."), stopped("Done.")])
		const result = await compactMessage(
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
		expect(result.segments.map((s) => s.type)).toEqual(["marker", "text", "marker", "marker", "text"])
		expect(JSON.stringify(vi.mocked(deps.slm).mock.calls)).not.toContain("secret")
		expect(JSON.stringify(result)).not.toContain("secret")
	})
})

it.each([
	"Yes.",
	"YES — the meaning is preserved.",
	"Both messages have the same meaning.",
	"They are semantically equivalent.",
])("accepts clear prose approval: %s", (text) => expect(affirmativeMeaning(text)).toBe(true))
it.each([
	"yesterday",
	"There is a yes in the original.",
	"Yes, mostly.",
	"No. Yes would be misleading.",
	"Yes, however it omits a detail.",
	"Probably yes.",
	'{"yes":false}',
])("rejects unclear and contradictory verdicts: %s", (text) => expect(affirmativeMeaning(text)).toBe(false))
