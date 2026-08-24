package clara.pipe.core.canonical

import clara.pipe.core.frames.SAFE_INTEGER
import kotlinx.serialization.json.boolean
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.double
import kotlinx.serialization.json.doubleOrNull
import kotlinx.serialization.json.long
import kotlinx.serialization.json.longOrNull
import java.math.BigDecimal
import java.security.MessageDigest

/**
 * Canonical JSON + SHA-256 for the pipe protocol (SPEC §5) — the Kotlin port of
 * packages/clara-pipe/src/canonical.ts.
 *
 * The canonical form is the cross-language contract: the box computes it (TS),
 * the app verifies it (Kotlin). The rules are pinned by test vectors
 * (vectors/canonical.json, vectors/canonical-loose.json), so both
 * implementations must reproduce them byte-for-byte.
 *
 * Rules (strict):
 * - Objects: keys sorted by UTF-8 byte order of the key string, no whitespace.
 * - Strings: literal UTF-8; only RFC 8259 required escapes (\" \\ and control
 *   chars U+0000..U+001F, the short forms \b \f \n \r \t and \u00XX for the rest).
 *   Non-ASCII is NOT \u-escaped.
 * - Numbers: safe integers only, serialized as minimal decimal integers.
 * - true / false / null as literals; arrays preserve order.
 *
 * Loose (JSON-column contents / digests): same, EXCEPT non-safe-integer numbers
 * serialize as their JSON number literal — the ECMAScript shortest-round-trip
 * formatting (JSON.stringify), which [jsNumberToString] reproduces byte-for-byte.
 */

/** A value in the canonical scope: the JSON value space as parsed from dynamic JSON. */
sealed class CValue {
	data class Str(
		val value: String,
	) : CValue()

	/** Safe integer (the strict scope). */
	data class Num(
		val value: Long,
	) : CValue()

	/** Non-integer double (loose scope only; strict serialization rejects it). */
	data class Flt(
		val value: Double,
	) : CValue()

	data class Bool(
		val value: Boolean,
	) : CValue()

	data object Null : CValue()

	data class Arr(
		val items: List<CValue>,
	) : CValue()

	data class Obj(
		val entries: Map<String, CValue>,
	) : CValue()
}

class CanonicalError(
	message: String,
) : RuntimeException(message)

/** Parse dynamic JSON (kotlinx JsonElement) into the canonical value space. */
fun toCValue(element: kotlinx.serialization.json.JsonElement): CValue =
	when (element) {
		is kotlinx.serialization.json.JsonNull -> {
			CValue.Null
		}

		is kotlinx.serialization.json.JsonPrimitive -> {
			when {
				element.isString -> {
					CValue.Str(element.content)
				}

				element.booleanOrNull != null -> {
					CValue.Bool(element.boolean)
				}

				else -> {
					// kotlinx' longOrNull truncates tiny decimals to 0 (5e-324 -> 0),
					// so trust it only when the literal text is exactly the integer —
					// mirroring the TS reference's Number.isSafeInteger scope.
					val l = element.longOrNull
					if (l != null && l in SAFE_INTEGER && element.content == l.toString()) {
						CValue.Num(l)
					} else {
						val d = element.doubleOrNull ?: throw CanonicalError("canonical: unsupported JSON value $element")
						CValue.Flt(d)
					}
				}
			}
		}

		is kotlinx.serialization.json.JsonArray -> {
			CValue.Arr(element.map { toCValue(it) })
		}

		is kotlinx.serialization.json.JsonObject -> {
			CValue.Obj(element.entries.associate { (k, v) -> k to toCValue(v) })
		}
	}

/**
 * Serialize to the strict canonical form. Throws [CanonicalError] on [CValue.Flt]
 * (the v1 row scope — JSON columns travel as pre-canonicalized strings, §6).
 */
fun canonicalJson(value: CValue): String = buildString { serialize(value, this, strict = true) }

/** Loose canonical: doubles serialize as their JSON number literal. */
fun canonicalJsonLoose(value: CValue): String = buildString { serialize(value, this, strict = false) }

private fun serialize(
	value: CValue,
	out: StringBuilder,
	strict: Boolean,
) {
	when (value) {
		is CValue.Null -> {
			out.append("null")
		}

		is CValue.Str -> {
			out.append(escapeString(value.value))
		}

		is CValue.Bool -> {
			out.append(if (value.value) "true" else "false")
		}

		is CValue.Num -> {
			out.append(value.value)
		}

		is CValue.Flt -> {
			if (strict) {
				throw CanonicalError("canonical: only safe integers are allowed in the canonical scope")
			} else {
				out.append(jsNumberToString(value.value))
			}
		}

		is CValue.Arr -> {
			out.append('[')
			value.items.forEachIndexed { i, item ->
				if (i > 0) out.append(',')
				serialize(item, out, strict)
			}
			out.append(']')
		}

		is CValue.Obj -> {
			val keys = value.entries.keys.sortedWith { a, b -> compareUtf8Bytes(a, b) }
			out.append('{')
			keys.forEachIndexed { i, key ->
				if (i > 0) out.append(',')
				out.append(escapeString(key))
				out.append(':')
				serialize(value.entries.getValue(key), out, strict)
			}
			out.append('}')
		}
	}
}

/**
 * SPEC §5: object keys sort by UTF-8 byte order. An explicit byte comparison —
 * no locale, no platform default ordering.
 */
private fun compareUtf8Bytes(
	a: String,
	b: String,
): Int {
	val xa = a.encodeToByteArray()
	val xb = b.encodeToByteArray()
	val n = minOf(xa.size, xb.size)
	var i = 0
	while (i < n) {
		if (xa[i] != xb[i]) return (xa[i].toInt() and 0xFF) - (xb[i].toInt() and 0xFF)
		i += 1
	}
	return xa.size - xb.size
}

/**
 * String escaping per SPEC §5: only the RFC 8259 required escapes.
 * Non-ASCII is NOT \u-escaped (literal UTF-8).
 */
internal fun escapeString(s: String): String {
	val out = StringBuilder(s.length + 2)
	out.append('"')
	for (ch in s) {
		when {
			ch == '"' -> {
				out.append("\\\"")
			}

			ch == '\\' -> {
				out.append("\\\\")
			}

			ch.code < 0x20 -> {
				when (ch.code) {
					0x08 -> out.append("\\b")
					0x0c -> out.append("\\f")
					0x0a -> out.append("\\n")
					0x0d -> out.append("\\r")
					0x09 -> out.append("\\t")
					else -> out.append("\\u%04x".format(ch.code))
				}
			}

			else -> {
				out.append(ch)
			}
		}
	}
	out.append('"')
	return out.toString()
}

/**
 * ECMAScript-compliant decimal formatting of a finite double — byte-identical to
 * JSON.stringify(value) in V8. This is the cross-language pin for loose digests:
 * the box (TS) and the app (Kotlin) must render the same double identically.
 *
 * Rules (ECMA-262 Number::toString, matching JSON number literals):
 * - 0 (and -0) → "0"
 * - integer-valued |v| < 1e21 → exact decimal integer
 * - 1e-6 ≤ |v| < 1e21 → plain decimal
 * - otherwise → scientific "d[.ddd]e[±]d" (mantissa trailing zeros dropped;
 *   V8 does not zero-pad the exponent)
 *
 * The significant digits come from the JDK's shortest-round-trip Double.toString
 * (JDK 9+), which yields the same unique minimal digits as V8's; only the
 * formatting (plain/scientific boundaries, exponent style) is re-applied here.
 */
internal fun jsNumberToString(v: Double): String {
	if (!v.isFinite()) throw CanonicalError("canonical: non-finite number $v")
	if (v == 0.0) return "0" // -0 normalizes, as in JS
	val sign = if (v < 0) "-" else ""
	val av = kotlin.math.abs(v)

	// Integer-valued and small enough: JS prints an exact decimal integer.
	if (av == kotlin.math.floor(av) && av < 1e21) {
		return sign + BigDecimal.valueOf(av).toBigInteger().toString()
	}

	// Shortest-round-trip digits via the JDK (guaranteed shortest since JDK 9),
	// then re-lay them out exactly like V8's Number::toString.
	// Subnormal exception: for |v| < 2.2250738585072014e-308 the JDK may pick
	// different (equally round-tripping) digits than V8 (it prints
	// Double.MIN_VALUE as "4.9E-324" where V8 prints "5e-324"). Find the
	// shortest round-trip digits from the exact decimal value instead.
	val s =
		if (av < 2.2250738585072014e-308) {
			val exact = BigDecimal(av)
			var k = 1
			var t = ""
			while (true) {
				t = exact.round(java.math.MathContext(k, java.math.RoundingMode.HALF_UP)).toString()
				if (t.toDouble() == av) break
				k++
			}
			t
		} else {
			av.toString()
		}
	val digits: String // significant digits (no dot, no exponent)
	val p: Int // digits before the decimal point (may be ≤ 0: "0.00...d")
	if ('E' in s) {
		// Java scientific mantissa always has exactly one digit before the dot.
		val parts = s.split('E')
		digits = parts[0].replace(".", "")
		p = 1 + parts[1].toInt()
	} else if ('.' in s) {
		val parts = s.split('.')
		if (parts[0] == "0") {
			// "0.xxx": the leading zero is not significant.
			digits = parts[1]
			p = 0
		} else {
			digits = parts[0] + parts[1]
			p = parts[0].length
		}
	} else {
		digits = s
		p = s.length
	}

	// Drop trailing zeros of the significant digits (JDK pads a single-digit
	// scientific mantissa as "1.0E21"; the value, and hence p, is unchanged).
	var d = digits
	while (d.length > 1 && d.endsWith("0")) d = d.dropLast(1)

	// Plain decimal for 1e-6 ≤ |v| < 1e21, i.e. p in [-5, 21].
	if (p in -5..21) {
		val body =
			if (p >= 1) {
				if (p >= d.length) d + "0".repeat(p - d.length) else d.substring(0, p) + "." + d.substring(p)
			} else {
				"0." + "0".repeat(-p) + d
			}
		return sign + body
	}

	// Scientific: d[.ddd] e [±] d... — V8 does NOT zero-pad the exponent
	// (JSON.stringify(1.5e-7) === "1.5e-7"); the vectors pin this.
	val exp = p - 1
	val mantissa = if (d.length == 1) d else d.substring(0, 1) + "." + d.substring(1)
	val expStr = (if (exp >= 0) "+" else "-") + kotlin.math.abs(exp).toString()
	return sign + mantissa + "e" + expStr
}

/** SHA-256 hex digest (lowercase) over the UTF-8 bytes of [input]. */
fun sha256Hex(input: String): String = sha256Hex(input.encodeToByteArray())

fun sha256Hex(input: ByteArray): String {
	val digest = MessageDigest.getInstance("SHA-256").digest(input)
	return digest.joinToString("") { "%02x".format(it) }
}

/** Digest over the strict canonical form. */
fun canonicalSha256Hex(value: CValue): String = sha256Hex(canonicalJson(value))

/**
 * Digest over the loose canonical form — the one used for batch checksums and state
 * versions (SPEC §5/§6): identical to the strict digest on integer data, tolerates
 * the floats in settings projections (e.g. memoryContext.minScore).
 */
fun canonicalSha256HexLoose(value: CValue): String = sha256Hex(canonicalJsonLoose(value))
