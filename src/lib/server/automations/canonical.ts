/** Deterministic JSON for Core automation event identities. */
function escapeString(s: string): string {
	let out = '"'
	for (const ch of s) {
		const code = ch.codePointAt(0)!
		if (ch === '"') out += '\\"'
		else if (ch === "\\") out += "\\\\"
		else if (code < 0x20) {
			switch (code) {
				case 0x08:
					out += "\\b"
					break
				case 0x0c:
					out += "\\f"
					break
				case 0x0a:
					out += "\\n"
					break
				case 0x0d:
					out += "\\r"
					break
				case 0x09:
					out += "\\t"
					break
				default:
					out += `\\u${code.toString(16).padStart(4, "0")}`
			}
		} else {
			out += ch
		}
	}
	out += '"'
	return out
}

function byUtf8Bytes(a: string, b: string): number {
	if (a < b) return -1
	if (a > b) return 1
	return 0
}

export function canonicalJsonLoose(value: unknown): string {
	const out: string[] = []
	serializeLoose(value, out)
	return out.join("")
}

function serializeLoose(value: unknown, out: string[]): void {
	if (value === null) {
		out.push("null")
		return
	}
	switch (typeof value) {
		case "string":
			out.push(escapeString(value))
			return
		case "boolean":
			out.push(value ? "true" : "false")
			return
		case "number":
			if (Number.isSafeInteger(value)) {
				out.push(String(Object.is(value, -0) ? 0 : value))
				return
			}
			if (!Number.isFinite(value)) throw new Error(`canonicalJsonLoose: non-finite number ${value}`)
			out.push(JSON.stringify(value))
			return
		case "object":
			break
		default:
			throw new Error(`canonicalJsonLoose: unsupported value type ${typeof value}`)
	}
	if (Array.isArray(value)) {
		out.push("[")
		for (let i = 0; i < value.length; i++) {
			if (i > 0) out.push(",")
			serializeLoose(value[i], out)
		}
		out.push("]")
		return
	}
	const keys = Object.keys(value).sort(byUtf8Bytes)
	out.push("{")
	for (let i = 0; i < keys.length; i++) {
		if (i > 0) out.push(",")
		out.push(escapeString(keys[i]))
		out.push(":")
		serializeLoose((value as Record<string, unknown>)[keys[i]], out)
	}
	out.push("}")
}
