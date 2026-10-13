/**
 * Template substitution for playbook step prompts and shell commands.
 *
 * Supported tokens:
 *   {{step-id.output}}              → outputs.get("step-id")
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
 * Missing required tokens throw. Add a trailing ? inside the token when an
 * absent value is intentional, e.g. {{previous-draft.output?}}.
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
		const parsed: unknown = JSON.parse(target)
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
		const parsed: unknown = JSON.parse(raw)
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

function renderRequired(match: string, value: unknown): string {
	const rendered = templateValue(value)
	if (rendered === undefined) throw new Error(`Template token ${match} did not resolve`)
	return rendered
}

function renderJsonRequired(match: string, value: unknown): string {
	if (value === undefined) throw new Error(`Template token ${match} did not resolve`)
	return JSON.stringify(value)
}

function renderOptional(value: unknown): string {
	return templateValue(value) ?? ""
}

function renderJsonOptional(value: unknown): string {
	return JSON.stringify(value ?? "")
}

function isReservedItemRef(id: string): boolean {
	return id === "item" || id === "outer" || id.startsWith("outer.")
}

const TEMPLATE_TOKEN_RE = /\{\{([^}]+)\}\}/g
const ITEM_TOKEN_RE = /^(?:outer\.)*item(?:\.[\w-]+)?(?:\.json)?$/
const STEP_OUTPUT_TOKEN_RE = /^[A-Za-z0-9_.-]+\.(?:output|json)$/
const STEP_FIELD_TOKEN_RE = /^[A-Za-z0-9_.-]+\.[\w-]+(?:\.json)?$/

function assertSupportedTemplateTokens(template: string): void {
	for (const match of template.matchAll(TEMPLATE_TOKEN_RE)) {
		const expression = match[1]
		if (expression !== expression.trim()) throw new Error(`Unsupported or unresolved template token ${match[0]}`)
		const requiredExpression = expression.endsWith("?") ? expression.slice(0, -1) : expression
		if (
			ITEM_TOKEN_RE.test(requiredExpression) ||
			STEP_OUTPUT_TOKEN_RE.test(requiredExpression) ||
			STEP_FIELD_TOKEN_RE.test(requiredExpression)
		)
			continue
		throw new Error(`Unsupported or unresolved template token ${match[0]}`)
	}
}

export function substitute(template: string, outputs: Map<string, string>, itemStack: string[] = []): string {
	assertSupportedTemplateTokens(template)

	// {{item.field.json}}, {{outer.item.field.json}} — JSON literal form for
	// loop item values, useful when item fields are piped into shell snippets.
	let result = template.replace(
		/\{\{((?:outer\.)*item(?:\.[\w-]+)?)\.json(\?)?\}\}/g,
		(match, chain: string, optional: string | undefined) => {
			const value = itemValue(chain, itemStack)
			return optional ? renderJsonOptional(value) : renderJsonRequired(match, value)
		},
	)

	// {{step-id.field.json}} — JSON literal form for fields extracted from a
	// previous step's JSON output.
	result = result.replace(
		/\{\{([A-Za-z0-9_.-]+)\.([\w-]+)\.json(\?)?\}\}/g,
		(match, id: string, field: string, optional: string | undefined) => {
			if (isReservedItemRef(id)) return match
			const value = outputFieldValue(outputs, id, field)
			return optional ? renderJsonOptional(value) : renderJsonRequired(match, value)
		},
	)

	// {{step-id.json}} — JSON string literal form, useful inside shell/Python
	// snippets where raw output could break quoting.
	result = result.replace(
		/\{\{([A-Za-z0-9_.-]+)\.json(\?)?\}\}/g,
		(match, id: string, optional: string | undefined) => {
			if (isReservedItemRef(id)) return match
			const value = outputs.get(id)
			return optional ? renderJsonOptional(value) : renderJsonRequired(match, value)
		},
	)

	// {{step-id.output}} — match anything not starting with "outer." or "item"
	result = result.replace(
		/\{\{([A-Za-z0-9_.-]+)\.output(\?)?\}\}/g,
		(match, id: string, optional: string | undefined) => {
			// Avoid colliding with {{item.field}}; if the id is literally "item" or
			// matches "outer", let the next pass handle it.
			if (isReservedItemRef(id)) return match
			const value = outputs.get(id)
			return optional ? renderOptional(value) : renderRequired(match, value)
		},
	)

	// {{step-id.field}} — field extracted from a previous step's JSON output.
	result = result.replace(
		/\{\{([A-Za-z0-9_.-]+)\.([\w-]+)(\?)?\}\}/g,
		(match, id: string, field: string, optional: string | undefined) => {
			if (isReservedItemRef(id)) return match
			const value = outputFieldValue(outputs, id, field)
			return optional ? renderOptional(value) : renderRequired(match, value)
		},
	)

	// {{item}}, {{item.field}}, {{outer.item}}, {{outer.outer.item.field}}, …
	result = result.replace(
		/\{\{((?:outer\.)*item(?:\.[\w-]+)?)(\?)?\}\}/g,
		(match, chain: string, optional: string | undefined) => {
			const value = itemValue(chain, itemStack)
			return optional ? renderOptional(value) : renderRequired(match, value)
		},
	)

	return result
}
