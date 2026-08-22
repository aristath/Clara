package clara.pipe.core

import clara.pipe.core.canonical.CValue
import clara.pipe.core.canonical.canonicalJson
import clara.pipe.core.canonical.canonicalJsonLoose
import clara.pipe.core.canonical.canonicalSha256Hex
import clara.pipe.core.canonical.canonicalSha256HexLoose
import clara.pipe.core.canonical.sha256Hex
import clara.pipe.core.canonical.toCValue
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.jupiter.api.Test
import java.io.File
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertTrue

/**
 * Runs the FROZEN cross-language vectors (packages/clara-pipe/vectors).
 * The TS runner (vectors.test.ts) asserts the same files against the TS
 * implementation; both must pass byte-for-byte.
 */
class VectorsTest {
	private val json = Json { ignoreUnknownKeys = true }

	private fun vectorsDir(): File {
		System.getProperty("clara.vectors.dir")?.let { return File(it) }
		var probe: File? = File(".").absoluteFile
		while (probe != null) {
			val candidate = File(probe, "packages/clara-pipe/vectors")
			if (candidate.isDirectory) return candidate
			probe = probe.parentFile
		}
		throw AssertionError("vectors dir not found (set CLARA_VECTORS_DIR)")
	}

	private fun load(name: String): String = File(vectorsDir(), name).readText()

	@Test
	fun `canonical vectors match byte for byte`() {
		val cases = json.parseToJsonElement(load("canonical.json")).jsonArray
		assertTrue(cases.isNotEmpty())
		for (case in cases) {
			val obj = case.jsonObject
			val name = obj["name"]!!.jsonPrimitive.content
			val input = toCValue(obj["input"]!!)
			val expect = obj["expect"]!!.jsonObject
			val canonical = canonicalJson(input)
			assertEquals(expect["canonical"]!!.jsonPrimitive.content, canonical, "canonical mismatch: $name")
			assertEquals(expect["sha256"]!!.jsonPrimitive.content, canonicalSha256Hex(input), "sha256 mismatch: $name")
		}
	}

	@Test
	fun `canonical-loose vectors match byte for byte`() {
		val cases = json.parseToJsonElement(load("canonical-loose.json")).jsonArray
		assertTrue(cases.isNotEmpty())
		for (case in cases) {
			val obj = case.jsonObject
			val name = obj["name"]!!.jsonPrimitive.content
			val input = toCValue(obj["input"]!!)
			val expect = obj["expect"]!!.jsonObject
			val canonical = canonicalJsonLoose(input)
			assertEquals(expect["canonical"]!!.jsonPrimitive.content, canonical, "loose canonical mismatch: $name")
			assertEquals(expect["sha256"]!!.jsonPrimitive.content, canonicalSha256HexLoose(input), "loose sha256 mismatch: $name")
		}
	}

	@Test
	fun `sha256 matches known vector`() {
		assertEquals("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad", sha256Hex("abc"))
	}

	@Test
	fun `strict rejects floats, loose accepts them`() {
		val element = json.parseToJsonElement("""{"a":0.35}""").jsonObject
		assertFailsWith<RuntimeException> { canonicalJson(toCValue(element)) }
		assertEquals("""{"a":0.35}""", canonicalJsonLoose(toCValue(element)))
	}

	@Test
	fun `keys sort by UTF-8 bytes`() {
		// UTF-8 byte order: "a" (0x61) < "b" (0x62) < "é" (0xC3 0xA9).
		val input =
			CValue.Obj(
				linkedMapOf("é" to CValue.Num(1), "b" to CValue.Num(2), "a" to CValue.Num(3)),
			)
		assertEquals("""{"a":3,"b":2,"é":1}""", canonicalJson(input))
	}

	@Test
	fun `string escaping matches the frozen rules`() {
		val input = CValue.Str("tab\tquote\"back\\ctrl\u0001→")
		assertEquals("\"tab\\tquote\\\"back\\\\ctrl\\u0001→\"", canonicalJson(input))
		assertTrue(canonicalJson(input).contains("→")) // literal UTF-8, NOT \u-escaped
	}

	@Test
	fun `number boundaries format like the JS JSON stringify rules`() {
		// The crux of the cross-language pin (JS Number formatting):
		val expect =
			mapOf(
				1e20 to "100000000000000000000",
				1e21 to "1e+21",
				1e-6 to "0.000001",
				1e-7 to "1e-7",
				1.5e-7 to "1.5e-7",
				-1.5e-12 to "-1.5e-12",
				9007199254740992.0 to "9007199254740992",
				1234.0 to "1234",
				-0.35 to "-0.35",
				5e-324 to "5e-324",
				123456789.12345678 to "123456789.12345678",
				0.0 to "0",
				-0.0 to "0",
			)
		for ((value, expected) in expect) {
			val element = kotlinx.serialization.json.JsonPrimitive(value)
			assertEquals(expected, canonicalJsonLoose(toCValue(element)), "number $value")
		}
	}
}
