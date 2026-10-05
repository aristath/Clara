type Schema = Record<string, unknown>

// Convert representations, never parse a numeric prefix or rely on JS truthiness.
export function normalizeNumber(value: unknown): unknown {
	if (typeof value !== "string") return value
	const text = value.trim()
	if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(text)) return value
	const number = Number(text)
	return Number.isFinite(number) ? number : value
}

export function normalizeBoolean(value: unknown): unknown {
	if (value === 1) return true
	if (value === 0) return false
	if (typeof value !== "string") return value
	switch (value.trim().toLowerCase()) {
		case "true":
		case "yes":
		case "on":
		case "1":
			return true
		case "false":
		case "no":
		case "off":
		case "0":
			return false
		default:
			return value
	}
}

/** Normalize only schema-described fields; handlers still own validation. */
export function normalizeToolArguments(args: Record<string, unknown>, schema: unknown): Record<string, unknown> {
	const normalized = normalizeValue(args, schema, schema, 0)
	return isRecord(normalized) ? normalized : args
}

function normalizeValue(value: unknown, schema: unknown, root: unknown, depth: number): unknown {
	if (!isRecord(schema) || depth > 32 || value === undefined) return value
	if (typeof schema.$ref === "string") {
		const referenced = resolveReference(schema.$ref, root)
		if (referenced) return normalizeValue(value, referenced, root, depth + 1)
	}
	if (Array.isArray(schema.allOf)) {
		const normalized = (schema.allOf as unknown[]).reduce<unknown>(
			(current, part) => normalizeValue(current, part, root, depth + 1),
			value,
		)
		if (schema.allOf.every((part) => matchesSchema(normalized, part, root, depth + 1))) value = normalized
	}
	const variants = schema.anyOf ?? schema.oneOf
	if (Array.isArray(variants)) {
		return normalizeVariants(value, variants, root, depth)
	}
	if (Array.isArray(schema.type)) {
		return normalizeVariants(
			value,
			schema.type.map((type: unknown) => ({ ...schema, type })),
			root,
			depth,
		)
	}
	if (Array.isArray(schema.enum)) {
		if (schema.enum.includes(value)) return value
		if (typeof value === "string") {
			const matches = schema.enum.filter(
				(entry) => typeof entry === "string" && entry.toLowerCase() === value.trim().toLowerCase(),
			)
			if (matches.length === 1) return matches[0]
		}
	}
	const type = schema.type ?? (isRecord(schema.properties) ? "object" : schema.items ? "array" : undefined)
	if (type === "number" || type === "integer") return normalizeNumber(value)
	if (type === "boolean") return normalizeBoolean(value)
	if (type === "string") {
		return typeof value === "boolean" || (typeof value === "number" && Number.isFinite(value))
			? String(value)
			: value
	}
	if (type === "object" || type === "array") {
		const parsed = parseContainer(value)
		if (type === "object" && isRecord(parsed)) {
			const properties = isRecord(schema.properties) ? schema.properties : {}
			return Object.fromEntries(
				Object.entries(parsed).map(([key, entry]) => {
					const propertySchema = Object.hasOwn(properties, key)
						? properties[key]
						: schema.additionalProperties
					return [key, normalizeValue(entry, propertySchema, root, depth + 1)]
				}),
			)
		}
		if (type === "array") {
			if (Array.isArray(parsed)) {
				return parsed.map((entry, index) =>
					normalizeValue(
						entry,
						Array.isArray(schema.items) ? schema.items[index] : schema.items,
						root,
						depth + 1,
					),
				)
			}
			// A single typed item is a clear singleton list. Malformed JSON is not.
			if (value !== null && !(typeof value === "string" && /^\s*[[{]/.test(value))) {
				const entry = normalizeValue(parsed, schema.items, root, depth + 1)
				if (isRecord(schema.items) && matchesSchema(entry, schema.items, root, depth + 1)) return [entry]
			}
		}
	}
	return value
}

function normalizeVariants(value: unknown, variants: unknown[], root: unknown, depth: number): unknown {
	// Preserve a representation already permitted by a union (e.g. string IDs).
	const native = variants.filter((variant) => matchesSchema(value, variant, root, depth + 1))
	const candidates = (native.length ? native : variants)
		.map((variant) => ({ variant, value: normalizeValue(value, variant, root, depth + 1) }))
		.filter((candidate) => matchesSchema(candidate.value, candidate.variant, root, depth + 1))
	if (!candidates.length) return value
	const first = candidates[0].value
	return candidates.every((candidate) => JSON.stringify(candidate.value) === JSON.stringify(first)) ? first : value
}

// Shape matching resolves union conversions. Range and business rules stay in validators.
function matchesSchema(value: unknown, schema: unknown, root: unknown, depth: number): boolean {
	if (!isRecord(schema) || depth > 32) return false
	if (typeof schema.$ref === "string")
		return matchesSchema(value, resolveReference(schema.$ref, root), root, depth + 1)
	if (Array.isArray(schema.enum) && !schema.enum.includes(value)) return false
	if (Object.hasOwn(schema, "const") && schema.const !== value) return false
	const variants = schema.anyOf ?? schema.oneOf
	if (Array.isArray(variants)) return variants.some((variant) => matchesSchema(value, variant, root, depth + 1))
	if (Array.isArray(schema.allOf) && !schema.allOf.every((part) => matchesSchema(value, part, root, depth + 1)))
		return false
	if (Array.isArray(schema.type))
		return schema.type.some((type: unknown) => matchesSchema(value, { ...schema, type }, root, depth + 1))
	switch (schema.type ?? (schema.properties ? "object" : schema.items ? "array" : undefined)) {
		case "null":
			return value === null
		case "number":
			return typeof value === "number" && Number.isFinite(value)
		case "integer":
			return typeof value === "number" && Number.isSafeInteger(value)
		case "boolean":
			return typeof value === "boolean"
		case "string":
			return typeof value === "string"
		case "array":
			return (
				Array.isArray(value) &&
				(!schema.items ||
					value.every((entry, index) =>
						matchesSchema(
							entry,
							Array.isArray(schema.items) ? schema.items[index] : schema.items,
							root,
							depth + 1,
						),
					))
			)
		case "object": {
			if (!isRecord(value)) return false
			if (
				Array.isArray(schema.required) &&
				!schema.required.every((key) => typeof key === "string" && Object.hasOwn(value, key))
			)
				return false
			return (
				!isRecord(schema.properties) ||
				Object.entries(schema.properties).every(
					([key, property]) =>
						!Object.hasOwn(value, key) || matchesSchema(value[key], property, root, depth + 1),
				)
			)
		}
		default:
			return true
	}
}

function parseContainer(value: unknown): unknown {
	if (typeof value !== "string" || !/^\s*[[{]/.test(value)) return value
	try {
		return JSON.parse(value) as unknown
	} catch {
		return value
	}
}

function resolveReference(reference: string, root: unknown): unknown {
	if (!reference.startsWith("#/")) return undefined
	let value = root
	for (const part of reference.slice(2).split("/")) {
		const key = part.replace(/~1/g, "/").replace(/~0/g, "~")
		if (!isRecord(value) || !Object.hasOwn(value, key)) return undefined
		value = value[key]
	}
	return value
}

function isRecord(value: unknown): value is Schema {
	return value !== null && typeof value === "object" && !Array.isArray(value)
}
