import { expect, it } from "vitest"
import { RuntimeOutputGuard, executableProtocolText } from "./protocol-text"
import { extractXmlToolCalls } from "./xml-tool-calls"

const call = '<tool_call><function=presence_write>{"text":"a state"}</function></tool_call>'
const runtime = `<clara_runtime>${call}</clara_runtime>`

it("removes echoed observations across every chunk boundary, including nested and incomplete blocks", () => {
	for (const block of [runtime, `<clara_runtime attr="value">${runtime}</clara_runtime>`, runtime.slice(0, -8)])
		for (let size = 1; size < runtime.length; size++) {
			const guard = new RuntimeOutputGuard()
			let output = ""
			for (let at = 0; at < block.length; at += size) output += guard.push(block.slice(at, at + size))
			expect(output + guard.finish()).toBe("")
		}
})

it.each(["`", '"', "'", "```xml\n", "~~~xml\n", "> "])(
	"preserves literal observations and never recovers calls from %s examples",
	(wrapper) => {
		const end = wrapper.startsWith("```")
			? "\n```"
			: wrapper.startsWith("~~~")
				? "\n~~~"
				: wrapper === "> "
					? ""
					: wrapper
		for (const body of [call, runtime]) {
			const value = wrapper + (wrapper === '"' ? body.replaceAll('"', '\\"') : body) + end
			const guard = new RuntimeOutputGuard()
			const text = [...value].map((ch) => guard.push(ch)).join("") + guard.finish()
			expect(text).toBe(value)
			expect(extractXmlToolCalls(executableProtocolText(value))).toEqual([])
		}
	},
)

it("preserves reasoning without allowing its quotes to change the following prose", () => {
	const guard = new RuntimeOutputGuard()
	const value = `<think>"An unfinished quote ${runtime}</think>${runtime}Visible.`
	expect([...value].map((ch) => guard.push(ch)).join("") + guard.finish()).toBe(
		`<think>"An unfinished quote ${runtime}</think>Visible.`,
	)
	expect(extractXmlToolCalls(executableProtocolText(value))).toEqual([])
})

it("recovers genuine XML calls with intact JSON, after reasoning and literal examples", () => {
	const value = `<think>${call}</think>\n\`${call}\`\n${runtime}\n${call}`
	expect(extractXmlToolCalls(executableProtocolText(value))).toMatchObject([
		{ name: "presence_write", arguments: '{"text":"a state"}' },
	])
})

it("keeps JSON quotes inside a quoted protocol example inert", () => {
	const embedded = `<tool_call><function=presence_write>{"text":"${call} ${call}"}</function></tool_call>`
	for (const body of [embedded, `<clara_runtime>${embedded}</clara_runtime>`]) {
		const value = `"${body}"`
		const guard = new RuntimeOutputGuard()
		expect([...value].map((ch) => guard.push(ch)).join("") + guard.finish()).toBe(value)
		expect(extractXmlToolCalls(executableProtocolText(value))).toEqual([])
		expect(extractXmlToolCalls(executableProtocolText(`${value}\n${call}`))).toHaveLength(1)
	}
})
