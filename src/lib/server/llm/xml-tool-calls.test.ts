import { describe, it, expect } from "vitest"
import { extractXmlToolCalls, stripXmlToolCalls } from "./xml-tool-calls"

describe("extractXmlToolCalls", () => {
	it("parses a single XML tool call", () => {
		const calls = extractXmlToolCalls('<tool_call><function=read_file>{"path":"/tmp/x"}</function></tool_call>')
		expect(calls).toHaveLength(1)
		expect(calls[0].name).toBe("read_file")
		expect(calls[0].arguments).toBe('{"path":"/tmp/x"}')
	})

	it("parses multiple XML tool calls", () => {
		const calls = extractXmlToolCalls(
			'<tool_call><function=a>{"x":1}</function></tool_call> noise ' +
				'<tool_call><function=b>{"y":2}</function></tool_call>',
		)
		expect(calls).toHaveLength(2)
		expect(calls.map((c) => c.name)).toEqual(["a", "b"])
	})

	it("tolerates the missing </function> closer", () => {
		const calls = extractXmlToolCalls('<tool_call><function=web_url_read>{"url":"https://x"}</tool_call>')
		expect(calls).toHaveLength(1)
		expect(calls[0].name).toBe("web_url_read")
		expect(calls[0].arguments).toBe('{"url":"https://x"}')
	})

	it("returns no calls for plain text", () => {
		expect(extractXmlToolCalls("Hello, world")).toHaveLength(0)
	})

	it("assigns unique ids to consecutive calls", () => {
		const calls = extractXmlToolCalls(
			"<tool_call><function=a>{}</function></tool_call>" + "<tool_call><function=a>{}</function></tool_call>",
		)
		expect(calls[0].id).not.toBe(calls[1].id)
	})

	it("hyphenated names are recovered", () => {
		const calls = extractXmlToolCalls("<tool_call><function=run-foo>{}</function></tool_call>")
		expect(calls[0].name).toBe("run-foo")
	})

	it("parses the <parameter=> dialect into JSON arguments", () => {
		const calls = extractXmlToolCalls(
			"<tool_call><function=todo_add>" +
				"<parameter=title>Buy milk</parameter>" +
				"<parameter=priority>high</parameter>" +
				"</function></tool_call>",
		)
		expect(calls).toHaveLength(1)
		expect(calls[0].name).toBe("todo_add")
		expect(JSON.parse(calls[0].arguments)).toEqual({ title: "Buy milk", priority: "high" })
	})

	it("coerces JSON-shaped parameter values (arrays, numbers, booleans) but keeps free text as strings", () => {
		const calls = extractXmlToolCalls(
			"<tool_call><function=todo_add>" +
				'<parameter=tags>["house", "civil-engineer"]</parameter>' +
				"<parameter=count>3</parameter>" +
				"<parameter=done>true</parameter>" +
				"<parameter=title>Call the engineer</parameter>" +
				"</function></tool_call>",
		)
		expect(JSON.parse(calls[0].arguments)).toEqual({
			tags: ["house", "civil-engineer"],
			count: 3,
			done: true,
			title: "Call the engineer",
		})
	})

	it("recovers a multi-line call with fictional Greek contact details", () => {
		const calls = extractXmlToolCalls(
			"<tool_call>\n<function=todo_add>\n" +
				"<parameter=description>\n Consultant for an example project. Address: Οδός Παραδείγματος 10-12, Παραδειγματούπολη. Phones: 0000000000, 0000000001 </parameter>\n" +
				"<parameter=priority>\n normal </parameter>\n" +
				'<parameter=tags>\n ["house", "civil-engineer"] </parameter>\n' +
				"<parameter=title>\n Call and visit Γιάννης Παράδειγμα at his office </parameter>\n" +
				"</function>\n</tool_call>",
		)
		expect(calls).toHaveLength(1)
		expect(calls[0].name).toBe("todo_add")
		const args = JSON.parse(calls[0].arguments) as {
			title?: string
			priority?: string
			tags?: string[]
			description?: string
		}
		expect(args.title).toBe("Call and visit Γιάννης Παράδειγμα at his office")
		expect(args.priority).toBe("normal")
		expect(args.tags).toEqual(["house", "civil-engineer"])
		expect(args.description).toContain("Οδός Παραδείγματος 10-12")
	})

	it("tolerates a missing final </parameter> closer", () => {
		const calls = extractXmlToolCalls(
			"<tool_call><function=search_memories><parameter=query>retirement plan</function></tool_call>",
		)
		expect(JSON.parse(calls[0].arguments)).toEqual({ query: "retirement plan" })
	})

	it('drops a call whose JSON body is truncated to a bare "{"', () => {
		// Regression guard: a malformed body must never be surfaced — re-sending
		// it to the backend caused a 500 (nlohmann parse_error.101 at column 2).
		expect(extractXmlToolCalls("<tool_call><function=todo_add>{</function></tool_call>")).toHaveLength(0)
	})

	it("drops a call with a non-object JSON body", () => {
		expect(extractXmlToolCalls('<tool_call><function=todo_add>"oops"</function></tool_call>')).toHaveLength(0)
		expect(extractXmlToolCalls("<tool_call><function=todo_add>[1,2]</function></tool_call>")).toHaveLength(0)
	})

	it("drops a truncated parse-error payload but keeps a sibling valid call", () => {
		const calls = extractXmlToolCalls(
			"Failed to parse input at pos 2: <tool_call><function=todo_add>{</tool_call>" +
				"<tool_call><function=todo_add><parameter=title>Buy milk</parameter></function></tool_call>",
		)
		expect(calls).toHaveLength(1)
		expect(JSON.parse(calls[0].arguments)).toEqual({ title: "Buy milk" })
	})
})

describe("stripXmlToolCalls", () => {
	it("removes the markup, preserving prose", () => {
		expect(stripXmlToolCalls("Here you go: <tool_call><function=a>{}</function></tool_call> done.")).toBe(
			"Here you go:  done.",
		)
	})

	it('returns "" for content that is only the markup', () => {
		expect(stripXmlToolCalls("<tool_call><function=a>{}</function></tool_call>")).toBe("")
	})
})
