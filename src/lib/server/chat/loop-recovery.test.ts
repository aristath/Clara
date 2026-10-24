import { expect, it } from "vitest"
import type OpenAI from "openai"
import { ReadProgress, recoveryText } from "./loop-recovery"

it("restores the actual request, saved place and latest outcome rather than a generic warning", () => {
	const text = recoveryText([
		{ role: "system", content: 'Conversation note: {"content":"Memory A saved; read-back pending"}' },
		{ role: "user", content: "Read each original message, save what is missing, then query and verify it." },
		{ role: "assistant", content: "Reading the first message." },
		{ role: "user", content: "Proceed" },
		{ role: "tool", tool_call_id: "save", content: 'Memory saved. {"id":"A"}' },
	])
	expect(text).toContain("query and verify")
	expect(text).toContain("read-back pending")
	expect(text).toContain('Latest user message: "Proceed"')
	expect(text).toContain("Memory saved")
	expect(text).not.toContain("No tool call is required")
})

it("detects unchanged rereads but lets useful long traversal and job polling continue", () => {
	const progress = new ReadProgress()
	let call = 0
	const result = (text: string): OpenAI.Chat.ChatCompletionMessageParam[] => [
		{ role: "tool", tool_call_id: `read-${++call}`, content: text },
	]
	expect(progress.observe("chat_read_file", '{"offset":0}', result("same page"))).toBe(false)
	expect(progress.observe("tools_list", "{}", result("Listed tools"))).toBe(false)
	expect(progress.observe("chat_read_file", '{"offset":0}', result("same page"))).toBe(false)
	expect(progress.observe("chat_read_file", '{"offset":0}', result("same page"))).toBe(true)
	for (let index = 0; index < 200; index++) {
		expect(progress.observe("next_chat_message", "{}", result(`Original message ${index}`))).toBe(false)
		expect(progress.observe("tool_job_status", "{}", result("pending"))).toBe(false)
	}
})

it("keeps fallback recovery data out of human intent and favors actual results over discovery", () => {
	const text = recoveryText([
		{ role: "user", content: "Read original messages and verify each save." },
		{ role: "user", content: "Proceed" },
		{
			role: "assistant",
			tool_calls: [{ type: "function", id: "read", function: { name: "next_chat_message", arguments: "{}" } }],
			content: null,
		},
		{ role: "tool", tool_call_id: "read", content: "Original message 14: I felt lonely in Luma." },
		{ role: "tool", tool_call_id: "other", content: "An unrelated saved memory." },
		{
			role: "assistant",
			tool_calls: [{ type: "function", id: "discover", function: { name: "tools_list", arguments: "{}" } }],
			content: null,
		},
		{ role: "tool", tool_call_id: "discover", content: "Listed conversation-memory tools." },
		{ role: "user", name: "clara_recovery", content: "Runtime message: earlier recovery control." },
	])
	expect(text).toContain('Latest user message: "Proceed"')
	expect(text).toContain("I felt lonely in Luma")
	expect(text).not.toContain("earlier recovery control")
	expect(text).not.toContain("Listed conversation-memory tools")
})

it("stops proved stagnant navigation after concrete recovery, and resets for new input", () => {
	const progress = new ReadProgress()
	const output: OpenAI.Chat.ChatCompletionMessageParam[] = [
		{ role: "tool", tool_call_id: "read", content: "Unchanged original page." },
	]
	for (let i = 0; i < 5; i++) expect(progress.observe("chat_read_file", '{"offset":0}', output)).toBe(i === 2)
	expect(() => progress.observe("chat_read_file", '{"offset":0}', output)).toThrow("reading position are preserved")
	progress.reset()
	expect(progress.observe("chat_read_file", '{"offset":0}', output)).toBe(false)
})
