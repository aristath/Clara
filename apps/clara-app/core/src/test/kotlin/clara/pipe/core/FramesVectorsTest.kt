package clara.pipe.core

import clara.pipe.core.frames.FrameParser
import clara.pipe.core.frames.PipeFrameError
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.jupiter.api.Test
import java.io.File
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertTrue

/**
 * Frame codec vectors — the same frames.json the TS runner executes.
 * The `hex` field is the full frame stream; `chunks` is the same stream
 * delivered in irregular splits (incremental parser check). Fatal cases
 * pin the stable error codes.
 */
class FramesVectorsTest {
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

	private fun hexToBytes(hex: String): ByteArray {
		val out = ByteArray(hex.length / 2)
		for (i in out.indices) out[i] = hex.substring(i * 2, i * 2 + 2).toInt(16).toByte()
		return out
	}

	private fun caseName(c: kotlinx.serialization.json.JsonObject): String = c["name"]!!.jsonPrimitive.content

	@Test
	fun `whole-stream delivery matches the vectors`() {
		val cases = json.parseToJsonElement(File(vectorsDir(), "frames.json").readText()).jsonArray
		for (case in cases) {
			val obj = case.jsonObject
			val expect = obj["expect"]!!.jsonObject
			val parser = FrameParser()
			val bytes = hexToBytes(obj["hex"]!!.jsonPrimitive.content)
			if (expect.containsKey("error")) {
				val code = expect["error"]!!.jsonPrimitive.content
				val err = assertFailsWith<PipeFrameError> { parser.feed(bytes) }
				assertEquals(code, err.errorCode, "case ${caseName(obj)}")
				assertEquals(true, err.fatal, "case ${caseName(obj)} must be fatal")
			} else {
				val frames = parser.feed(bytes)
				val expected = expect["frames"]!!.jsonArray
				assertEquals(expected.size, frames.size, "case ${caseName(obj)}: frame count")
				frames.zip(expected).forEach { (frame, exp) ->
					val e = exp.jsonObject
					assertEquals(e["t"]!!.jsonPrimitive.content, frame.type, "case ${caseName(obj)}: t")
					assertEquals(e["seq"]!!.jsonPrimitive.content.toLong(), frame.seq, "case ${caseName(obj)}: seq")
				}
			}
		}
	}

	@Test
	fun `split delivery matches the vectors`() {
		val cases = json.parseToJsonElement(File(vectorsDir(), "frames.json").readText()).jsonArray
		var splitCases = 0
		for (case in cases) {
			val obj = case.jsonObject
			val chunks = obj["chunks"] ?: continue
			val expect = obj["expect"]!!.jsonObject
			if (!expect.containsKey("frames")) continue
			assertTrue(chunks.jsonArray.size > 1, "case ${caseName(obj)}: chunks must split the stream")
			splitCases++
			val parser = FrameParser()
			val frames = chunks.jsonArray.flatMap { chunk -> parser.feed(hexToBytes(chunk.jsonPrimitive.content)) }
			val expected = expect["frames"]!!.jsonArray
			assertEquals(expected.size, frames.size, "case ${caseName(obj)}: frame count (split)")
			frames.zip(expected).forEach { (frame, exp) ->
				val e = exp.jsonObject
				assertEquals(e["t"]!!.jsonPrimitive.content, frame.type, "case ${caseName(obj)}: t (split)")
				assertEquals(e["seq"]!!.jsonPrimitive.content.toLong(), frame.seq, "case ${caseName(obj)}: seq (split)")
			}
		}
		assertTrue(splitCases >= 2, "expected at least two split-delivery cases to be present")
	}

	@Test
	fun `encode round-trips through the parser`() {
		val parser = FrameParser()
		val bytes =
			clara.pipe.core.frames.encodeFrame(
				kotlinx.serialization.json.buildJsonObject {
					put("t", kotlinx.serialization.json.JsonPrimitive("ping"))
					put("seq", kotlinx.serialization.json.JsonPrimitive(7L))
				},
			)
		val frames = parser.feed(bytes)
		assertEquals(1, frames.size)
		assertEquals("ping", frames[0].type)
		assertEquals(7L, frames[0].seq)
	}
}
