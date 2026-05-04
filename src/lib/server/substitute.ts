/**
 * Template substitution for workflow step prompts and shell commands.
 *
 * Supported tokens:
 *   {{step-id.output}}              → outputs.get("step-id") if present, left as-is otherwise
 *   {{step-id.json}}                → outputs.get("step-id") encoded as a JSON string literal
 *   {{item}}                        → innermost loop's current item (raw string)
 *   {{item.field}}                  → JSON field of innermost loop's item
 *   {{outer.item}}                  → next-outer loop's item
 *   {{outer.item.field}}            → JSON field of next-outer loop's item
 *   {{outer.outer.item[.field]}}    → grandparent loop, etc.
 *
 * `itemStack` is innermost-first: stack[0] is the current loop, stack[1] the
 * one wrapping it, and so on. Outside any loop the stack is empty.
 */
export function substitute(
	template: string,
	outputs: Map<string, string>,
	itemStack: string[] = [],
): string {
	// {{step-id.json}} — JSON string literal form, useful inside shell/Python
	// snippets where raw output could break quoting.
	let result = template.replace(/\{\{([\w-]+)\.json\}\}/g, (match, id) => {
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

	// {{item}}, {{item.field}}, {{outer.item}}, {{outer.outer.item.field}}, …
	result = result.replace(/\{\{((?:outer\.)*item(?:\.[\w-]+)?)\}\}/g, (match, chain: string) => {
		// Count "outer." prefixes
		let level = 0
		let rest = chain
		while (rest.startsWith("outer.")) {
			level++
			rest = rest.slice(6)
		}
		const target = itemStack[level]
		if (target === undefined) return match

		// rest is "item" or "item.field"
		if (rest === "item") return target
		const field = rest.slice(5) // strip "item."
		try {
			const parsed = JSON.parse(target)
			if (typeof parsed === "object" && parsed !== null && field in parsed) {
				const val = (parsed as Record<string, unknown>)[field]
				return typeof val === "string" ? val : JSON.stringify(val)
			}
			return match
		} catch {
			return match
		}
	})

	return result
}
