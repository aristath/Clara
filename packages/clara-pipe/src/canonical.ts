/**
 * Canonical JSON + SHA-256 for the pipe protocol.
 *
 * The canonical form is the cross-language contract: the box computes it (TS),
 * the app verifies it (Kotlin). The rules are pinned by test vectors, so both
 * implementations must reproduce them byte-for-byte. See SPEC.md §5.
 *
 * Rules (SPEC §5):
 * - Objects: keys sorted by UTF-8 byte order of the key string, no whitespace.
 * - Strings: literal UTF-8; only RFC 8259 required escapes
 *   (\" \\ and control chars U+0000..U+001F, the short forms \b \f \n \r \t
 *   and \u00XX for the rest).
 * - Numbers: safe integers only, serialized as minimal decimal integers
 *   (-0 normalized to 0). v1 changelog rows contain no other numbers (SPEC §6).
 * - true / false / null as literals; arrays preserve order.
 */

export function canonicalJson(value: unknown): string {
	const out: string[] = []
	serialize(value, out)
	return out.join("")
}

function serialize(value: unknown, out: string[]): void {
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
			serializeNumber(value, out)
			return
		case "object":
			break
		default:
			throw new Error(`canonicalJson: unsupported value type ${typeof value}`)
	}
	if (Array.isArray(value)) {
		out.push("[")
		for (let i = 0; i < value.length; i++) {
			if (i > 0) out.push(",")
			serialize(value[i], out)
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
		serialize((value as Record<string, unknown>)[keys[i]], out)
	}
	out.push("}")
}

function serializeNumber(value: number, out: string[]): void {
	if (!Number.isFinite(value)) throw new Error(`canonicalJson: non-finite number ${value}`)
	if (Object.is(value, -0)) value = 0
	if (!Number.isSafeInteger(value)) {
		throw new Error(`canonicalJson: only safe integers are allowed in the canonical scope, got ${value}`)
	}
	out.push(String(value))
}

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

/** UTF-8 byte-wise key ordering (matches code-unit ordering for ASCII and is deterministic for all UTF-8). */
function byUtf8Bytes(a: string, b: string): number {
	if (a < b) return -1
	if (a > b) return 1
	return 0
}

/**
 * Loose canonical JSON: same rules as canonicalJson EXCEPT numbers — non-safe-integer
 * numbers serialize as their JSON number literal (JSON.stringify form) instead of
 * throwing. This is the canonical form for JSON-column contents (SPEC §5), where the
 * data is arbitrary user/LLM JSON and may contain floats (0.35) or big numbers.
 * Safe integers serialize exactly as in canonicalJson, so the two agree on integer
 * data. Vectors: vectors/canonical-loose.json (pinned; Kotlin must match JSON
 * number-literal formatting for doubles — a mismatch fails a checksum, which fails
 * safe by re-requesting from the last-good cursor).
 */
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

/**
 * SHA-256 hex digest over UTF-8 bytes. Uses the platform WebCrypto (Node 18+,
 * browsers). The vectors pin expected digests so every implementation matches.
 */
export async function sha256Hex(input: string | Uint8Array): Promise<string> {
	const bytes = typeof input === "string" ? new TextEncoder().encode(input) : input
	const digest = await crypto.subtle.digest("SHA-256", bytes as BufferSource)
	return Array.from(new Uint8Array(digest))
		.map((b) => b.toString(16).padStart(2, "0"))
		.join("")
}

/** sha256 over the canonical JSON of `value` (the `batchSha256` / version primitive). */
export async function canonicalSha256Hex(value: unknown): Promise<string> {
	return sha256Hex(canonicalJson(value))
}

/**
 * Loose digest: sha256 over the LOOSE canonical form. This is the digest used for
 * batch checksums and state versions (SPEC §5/§6): identical to the strict digest on
 * integer data, but it tolerates the floats that live in settings projections
 * (e.g. memoryContext.minScore) and any future non-integer state value.
 */
export async function canonicalSha256HexLoose(value: unknown): Promise<string> {
	return sha256Hex(canonicalJsonLoose(value))
}
