import { describe, it, expect } from "vitest"
import { interpretationCall } from "./interpretation-engine"

function substitute(template: string, outputs: Map<string, string>, items: string[] = []): string {
	return interpretationCall("substitute", [template, [...outputs], items])
}

describe("substitute — step output references", () => {
	it("expands {{id.output}} when present", () => {
		const out = new Map([["fetch", "hello world"]])
		expect(substitute("Got: {{fetch.output}}", out)).toBe("Got: hello world")
	})

	it("throws when {{id.output}} is missing", () => {
		expect(() => substitute("{{missing.output}}", new Map())).toThrow(/did not resolve/)
	})

	it("expands hyphenated step ids", () => {
		const out = new Map([["my-step", "X"]])
		expect(substitute("{{my-step.output}}", out)).toBe("X")
	})

	it("expands dotted step ids", () => {
		const out = new Map([["fetch.one", "X"]])
		expect(substitute("{{fetch.one.output}}", out)).toBe("X")
	})

	it("expands {{id.json}} as a JSON string literal", () => {
		const out = new Map([["query", 'Airbus "moat" $playbook']])
		expect(substitute("q = {{query.json}}", out)).toBe('q = "Airbus \\"moat\\" $playbook"')
	})

	it("expands JSON fields from step output", () => {
		const out = new Map([["save-thesis", '{"memory":"2026-05-05 | AIR.EU | thesis | durable","count":2}']])
		expect(substitute("{{save-thesis.memory}} / {{save-thesis.count}}", out)).toBe(
			"2026-05-05 | AIR.EU | thesis | durable / 2",
		)
	})

	it("expands JSON fields from dotted step ids", () => {
		const out = new Map([["fetch.one", '{"title":"Airbus","count":2}']])
		expect(substitute("{{fetch.one.title}} / {{fetch.one.count.json}}", out)).toBe("Airbus / 2")
	})

	it("expands JSON fields from step output as JSON literals", () => {
		const out = new Map([["save-thesis", '{"memory":"Airbus \\"moat\\"","tags":["a","b"]}']])
		expect(substitute("m = {{save-thesis.memory.json}}; t = {{save-thesis.tags.json}}", out)).toBe(
			'm = "Airbus \\"moat\\""; t = ["a","b"]',
		)
	})

	it("throws when {{id.json}} is missing", () => {
		expect(() => substitute("{{missing.json}}", new Map())).toThrow(/did not resolve/)
	})

	it("supports explicit optional step refs", () => {
		expect(substitute("a={{missing.output?}} b={{missing.json?}}", new Map())).toBe('a= b=""')
	})

	it("preserves literal template braces inside substituted output values", () => {
		const out = new Map([["draft", "Keep {{literal}} in this generated Markdown."]])
		expect(substitute("const content = {{draft.json}};", out)).toBe(
			'const content = "Keep {{literal}} in this generated Markdown.";',
		)
	})

	it("throws for unsupported tokens in the original template", () => {
		expect(() => substitute("{{not-a-supported-token}}", new Map())).toThrow(
			/Unsupported or unresolved template token/,
		)
	})
})

describe("substitute — innermost item", () => {
	it("replaces {{item}} with the raw string when stack is non-empty", () => {
		expect(substitute("{{item}}", new Map(), ["raw-string"])).toBe("raw-string")
	})

	it("throws when {{item}} is used outside a loop", () => {
		expect(() => substitute("{{item}}", new Map(), [])).toThrow(/did not resolve/)
	})

	it("replaces {{item.field}} with parsed JSON value", () => {
		expect(substitute("{{item.symbol}}", new Map(), ['{"symbol":"AAPL","name":"Apple"}'])).toBe("AAPL")
	})

	it("JSON-stringifies non-string fields", () => {
		expect(substitute("{{item.tags}}", new Map(), ['{"tags":["a","b"]}'])).toBe('["a","b"]')
	})

	it("expands {{item.field.json}} as a JSON literal", () => {
		expect(substitute("name = {{item.name.json}}", new Map(), ['{"name":"Airbus \\"SE\\""}'])).toBe(
			'name = "Airbus \\"SE\\""',
		)
	})

	it("expands {{item.json}} as a JSON string literal of the raw item", () => {
		expect(substitute("item = {{item.json}}", new Map(), ['{"symbol":"AAPL"}'])).toBe(
			'item = "{\\"symbol\\":\\"AAPL\\"}"',
		)
	})

	it("throws when {{item.field}} is used on a non-JSON item", () => {
		expect(() => substitute("{{item.symbol}}", new Map(), ["plain"])).toThrow(/did not resolve/)
	})

	it("throws when {{item.field}} references a missing field", () => {
		expect(() => substitute("{{item.missing}}", new Map(), ['{"symbol":"AAPL"}'])).toThrow(/did not resolve/)
	})

	it("supports explicit optional item refs", () => {
		expect(substitute("x={{item.missing?}} y={{item.missing.json?}}", new Map(), ['{"symbol":"AAPL"}'])).toBe(
			'x= y=""',
		)
	})
})

describe("substitute — outer items", () => {
	const security = '{"symbol":"AAPL","name":"Apple"}'
	const article = '{"url":"https://example.com/x","title":"Foo"}'
	const stack = [article, security] // innermost-first

	it("{{outer.item.field}} accesses the parent loop", () => {
		expect(substitute("{{outer.item.symbol}}", new Map(), stack)).toBe("AAPL")
	})

	it("{{item.field}} still accesses the innermost loop", () => {
		expect(substitute("{{item.url}}", new Map(), stack)).toBe("https://example.com/x")
	})

	it("a single string can mix inner and outer", () => {
		const tpl = "{{outer.item.symbol}} — read {{item.url}}"
		expect(substitute(tpl, new Map(), stack)).toBe("AAPL — read https://example.com/x")
	})

	it("{{outer.outer.item.field}} walks two levels", () => {
		const grand = '{"region":"EU"}'
		const stack2 = [article, security, grand]
		expect(substitute("{{outer.outer.item.region}}", new Map(), stack2)).toBe("EU")
	})

	it("{{outer.item}} returns the raw string", () => {
		expect(substitute("{{outer.item}}", new Map(), stack)).toBe(security)
	})

	it("throws when {{outer.item.field}} references a missing parent loop", () => {
		expect(() => substitute("{{outer.item.symbol}}", new Map(), [article])).toThrow(/did not resolve/)
	})
})

describe("substitute — coexistence with output references", () => {
	it("throws for unsupported item output tokens", () => {
		const out = new Map([["item", "should-not-be-used"]])
		const tpl = "{{item.output}}"
		expect(() => substitute(tpl, out, [])).toThrow(/did not resolve/)
	})

	it("handles outputs and items in the same template", () => {
		const out = new Map([["date", "2026-05-01"]])
		const tpl = "{{date.output}} | {{item.symbol}} | {{outer.item.region}}"
		const stack = ['{"symbol":"AAPL"}', '{"region":"EU"}']
		expect(substitute(tpl, out, stack)).toBe("2026-05-01 | AAPL | EU")
	})
})
