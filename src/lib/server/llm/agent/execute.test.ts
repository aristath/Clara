import { describe, it, expect, vi } from "vitest"
import { executeToolCall } from "./execute"
import type { ToolCall } from "./tool-call-accumulator"
import { TOOL_RESULT_LIMIT_CHARS } from "../../tools/output-limit"

const call: ToolCall = { id: "c1", name: "get_weather", arguments: '{"city":"Corinth"}' }

describe("executeToolCall", () => {
	it("runs the tool and pairs the result to the call id", async () => {
		const msg = await executeToolCall(call, () => Promise.resolve("18°C and sunny"))
		expect(msg).toEqual({ role: "tool", tool_call_id: "c1", content: "18°C and sunny" })
	})

	it("passes the parsed arguments to the runner", async () => {
		const run = vi.fn(() => Promise.resolve("ok"))
		await executeToolCall(call, run)
		expect(run).toHaveBeenCalledWith("get_weather", { city: "Corinth" }, "c1")
	})

	it("omits oversized tool results before returning them to the model", async () => {
		const oversized = "x".repeat(TOOL_RESULT_LIMIT_CHARS + 1)
		const msg = await executeToolCall(call, () => Promise.resolve(oversized))
		expect(msg.content).toContain("Tool output omitted because it was too large.")
		expect(msg.content).not.toContain(oversized)
	})

	it("turns a thrown error into an Error: result instead of propagating", async () => {
		const msg = await executeToolCall(call, () => Promise.reject(new Error("backend exploded")))
		expect(msg.content).toBe("Error: backend exploded")
		expect(msg.tool_call_id).toBe("c1")
	})

	it("reports malformed arguments without invoking the runner", async () => {
		const run = vi.fn(() => Promise.resolve("ok"))
		const msg = await executeToolCall({ id: "c1", name: "f", arguments: "{not json" }, run)
		expect(run).not.toHaveBeenCalled()
		expect(msg.content).toContain("Error:")
	})

	it("treats empty arguments as an empty object", async () => {
		const run = vi.fn(() => Promise.resolve("ok"))
		await executeToolCall({ id: "c1", name: "f", arguments: "" }, run)
		expect(run).toHaveBeenCalledWith("f", {}, "c1")
	})
})
