/**
 * Template substitution for pipeline step prompts and shell commands.
 *
 * Supported tokens:
 *   {{step-id.output}}              → outputs.get("step-id") if present, left as-is otherwise
 *   {{step-id.json}}                → outputs.get("step-id") encoded as a JSON string literal
 *   {{step-id.field}}               → JSON field from outputs.get("step-id")
 *   {{step-id.field.json}}          → JSON field encoded as a JSON literal
 *   {{item}}                        → innermost loop's current item (raw string)
 *   {{item.field}}                  → JSON field of innermost loop's item
 *   {{item.field.json}}             → JSON field encoded as a JSON literal
 *   {{outer.item}}                  → next-outer loop's item
 *   {{outer.item.field}}            → JSON field of next-outer loop's item
 *   {{outer.outer.item[.field]}}    → grandparent loop, etc.
 *
 * `itemStack` is innermost-first: stack[0] is the current loop, stack[1] the
 * one wrapping it, and so on. Outside any loop the stack is empty.
 */

function itemValue(chain: string, itemStack: string[]): unknown {
	let level = 0
	let rest = chain
	while (rest.startsWith("outer.")) {
		level++
		rest = rest.slice(6)
	}
	const target = itemStack[level]
	if (target === undefined) return undefined
	if (rest === "item") return target
	const field = rest.slice(5)
	try {
		const parsed = JSON.parse(target)
		if (typeof parsed === "object" && parsed !== null && field in parsed) {
			return (parsed as Record<string, unknown>)[field]
		}
		return undefined
	} catch {
		return undefined
	}
}

function outputFieldValue(outputs: Map<string, string>, id: string, field: string): unknown {
	const raw = outputs.get(id)
	if (raw === undefined) return undefined
	try {
		const parsed = JSON.parse(raw)
		if (typeof parsed === "object" && parsed !== null && field in parsed) {
			return (parsed as Record<string, unknown>)[field]
		}
		return undefined
	} catch {
		return undefined
	}
}

function templateValue(value: unknown): string | undefined {
	if (value === undefined) return undefined
	return typeof value === "string" ? value : JSON.stringify(value)
}

export function substitute(
	template: string,
	outputs: Map<string, string>,
	itemStack: string[] = [],
): string {
	// {{item.field.json}}, {{outer.item.field.json}} — JSON literal form for
	// loop item values, useful when item fields are piped into shell snippets.
	let result = template.replace(/\{\{((?:outer\.)*item(?:\.[\w-]+)?)\.json\}\}/g, (match, chain: string) => {
		const value = itemValue(chain, itemStack)
		if (value !== undefined) return JSON.stringify(value)
		return match
	})

	// {{step-id.field.json}} — JSON literal form for fields extracted from a
	// previous step's JSON output.
	result = result.replace(/\{\{([\w-]+)\.([\w-]+)\.json\}\}/g, (match, id: string, field: string) => {
		if (id === "item" || id === "outer") return match
		const value = outputFieldValue(outputs, id, field)
		if (value !== undefined) return JSON.stringify(value)
		return match
	})

	// {{step-id.json}} — JSON string literal form, useful inside shell/Python
	// snippets where raw output could break quoting.
	result = result.replace(/\{\{([\w-]+)\.json\}\}/g, (match, id) => {
		if (id === "item" || id === "outer") return match
		if (outputs.has(id)) return JSON.stringify(outputs.get(id)!)
		console.warn(`substitute: {{${id}.json}} did not resolve — step has not run yet or id is misspelled`)
		return match
	})

	// {{step-id.output}} — match anything not starting with "outer." or "item"
	result = result.replace(/\{\{([\w-]+)\.output\}\}/g, (match, id) => {
		// Avoid colliding with {{item.field}}; if the id is literally "item" or
		// matches "outer", let the next pass handle it.
		if (id === "item" || id === "outer") return match
		if (outputs.has(id)) return outputs.get(id)!
		// Surface unresolved references — silent fall-through made it painful
		// to tell whether a step ran or the template just had a typo.
		console.warn(`substitute: {{${id}.output}} did not resolve — step has not run yet or id is misspelled`)
		return match
	})

	// {{step-id.field}} — field extracted from a previous step's JSON output.
	result = result.replace(/\{\{([\w-]+)\.([\w-]+)\}\}/g, (match, id: string, field: string) => {
		if (id === "item" || id === "outer") return match
		const value = outputFieldValue(outputs, id, field)
		const rendered = templateValue(value)
		return rendered === undefined ? match : rendered
	})

	// {{item}}, {{item.field}}, {{outer.item}}, {{outer.outer.item.field}}, …
	result = result.replace(/\{\{((?:outer\.)*item(?:\.[\w-]+)?)\}\}/g, (match, chain: string) => {
		const value = itemValue(chain, itemStack)
		const rendered = templateValue(value)
		return rendered === undefined ? match : rendered
	})

	return result
}
