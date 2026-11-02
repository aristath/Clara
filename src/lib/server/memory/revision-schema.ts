/** The harness owns the storage contract; prose prompts describe the work. */
export function revisionResponseFormat(accounts: { id: string }[], incoming?: { id: string }) {
	const existingIds = accounts.map((account) => account.id)
	const discardIds = [...new Set([...existingIds, ...(incoming ? [incoming.id] : [])])]
	const text = { type: "string", minLength: 1 }
	const strings = { type: "array", items: text }
	const object = (properties: Record<string, unknown>, required = Object.keys(properties)) => ({
		type: "object",
		properties,
		required,
		additionalProperties: false,
	})
	const references = existingIds.length
		? { type: "array", items: { type: "string", enum: existingIds } }
		: { type: "array", items: text, maxItems: 0 }
	const value = { $ref: "#/$defs/value" }
	const date = { type: "string", pattern: "^[0-9]{4}(-(0[1-9]|1[0-2])(-(0[1-9]|[12][0-9]|3[01]))?)?$" }
	const precision = { approximate: { type: "boolean" }, description: { type: "string" } }
	const time = {
		anyOf: [
			object({ date, ...precision }, ["date"]),
			object({ start: date, end: date, ...precision }, ["start"]),
			object({ start: date, end: date, ...precision }, ["end"]),
			object({ unknown: { const: true }, description: { type: "string" } }, ["unknown"]),
		],
	}
	const fields = {
		title: { ...text, pattern: "^[^\\r\\n]+$" },
		subject: text,
		aliases: strings,
		replaces: references,
		text,
		taxonomies: {
			type: "object",
			properties: Object.fromEntries(
				["memory_type", "topics"].map((name) => [
					name,
					{
						type: "array",
						minItems: 1,
						items: object({ type: { const: "text" }, text }),
					},
				]),
			),
			required: ["memory_type", "topics"],
			additionalProperties: { type: "array", items: value },
		},
	}
	const schema = {
		...object({
			memories: {
				type: "array",
				items: object(fields),
			},
			needs_context: strings,
			discard: {
				type: "array",
				...(discardIds.length ? {} : { maxItems: 0 }),
				items: object({
					id: discardIds.length ? { type: "string", enum: discardIds } : text,
					reason: text,
				}),
			},
		}),
		$defs: {
			value: {
				anyOf: [
					object({ type: { const: "text" }, text }),
					object({ type: { const: "number" }, number: { type: "number" } }),
					object({ type: { const: "boolean" }, boolean: { type: "boolean" } }),
					object({ type: { const: "list" }, items: { type: "array", items: value } }),
					object({ type: { const: "time" }, time }),
				],
			},
		},
	}
	return { type: "json_schema" as const, json_schema: { name: "memory_revision", strict: true, schema } }
}
