package clara.pipe.core.frames

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.long
import kotlinx.serialization.json.longOrNull
import java.io.ByteArrayOutputStream
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.nio.charset.StandardCharsets

/**
 * Pipe frame codec (SPEC §3) — the Kotlin port of packages/clara-pipe/src/frames.ts.
 *
 * Frame = 8-byte header + JSON payload (UTF-8).
 *   header: bytes 0-3 magic "CLP1" (0x43 0x4C 0x50 0x31), bytes 4-7 big-endian uint32 payload length.
 * The version is carried in the magic: an incompatible protocol becomes "CLP2" and both ends
 * reject it at the magic check.
 *
 * Frames are dynamic JSON objects (the per-verb payloads are the connection layer's
 * concern); the only structural invariants are `t: string` and `seq: safe integer`.
 */

const val PIPE_MAGIC: Int = 0x43_4C_50_31 // "CLP1"
const val PIPE_HEADER_SIZE: Int = 8
const val MAX_FRAME_PAYLOAD: Int = 16 * 1024 * 1024 // 16 MiB hard cap

/** JS Number.isSafeInteger: |n| ≤ 2^53 − 1. Frames carry safe-integer seqs. */
val SAFE_INTEGER: ClosedRange<Long> = -9_007_199_254_740_991L..9_007_199_254_740_991L

/** A frame: the dynamic JSON payload as parsed by the codec. */
class PipeFrame(
	val payload: JsonObject,
) {
	val type: String
		get() = payload["t"]?.jsonPrimitive?.content ?: error("frame missing 't'")
	val seq: Long
		get() = payload["seq"]?.jsonPrimitive?.long ?: error("frame missing 'seq'")

	override fun equals(other: Any?): Boolean = other is PipeFrame && other.payload == payload

	override fun hashCode(): Int = payload.hashCode()

	override fun toString(): String = payload.toString()
}

/**
 * Codec error. [fatal] mirrors the TS PipeFrameError: a fatal error means the connection
 * must be dropped — a corrupted stream cannot be resynchronized.
 * [errorCode] is the stable vector code (frames.json `expect.error`) — the message
 * is free-form, the code is the contract.
 */
class PipeFrameError(
	message: String,
	val errorCode: String,
	val fatal: Boolean = false,
) : RuntimeException(message) {
	companion object {
		const val BAD_MAGIC = "bad-magic"
		const val OVERSIZED_LENGTH = "oversized-length"
		const val INVALID_UTF8 = "invalid-utf8"
		const val NON_OBJECT_JSON = "non-object-json"
		const val MISSING_T = "missing-t"
		const val MISSING_SEQ = "missing-seq"
		const val INVALID = "invalid"
	}
}

/** JSON for frame payloads: the wire format is plain JSON (no custom serializers). */
val PipeJson: Json = Json { ignoreUnknownKeys = true }

/** Encode a frame object into header + payload bytes. The caller sets `t` and `seq`. */
fun encodeFrame(frame: JsonObject): ByteArray {
	val t = frame["t"] as? JsonPrimitive
	if (t == null || !t.isString || t.content.isEmpty()) {
		throw PipeFrameError("frame missing 't'", PipeFrameError.MISSING_T)
	}
	val seq = (frame["seq"] as? JsonPrimitive)?.longOrNull
	if (seq == null || !SAFE_INTEGER.contains(seq)) throw PipeFrameError("frame missing valid 'seq'", PipeFrameError.MISSING_SEQ)
	val payloadBytes = PipeJson.encodeToString(JsonObject.serializer(), frame).toByteArray(StandardCharsets.UTF_8)
	if (payloadBytes.size > MAX_FRAME_PAYLOAD) {
		throw PipeFrameError("frame payload ${payloadBytes.size} exceeds max $MAX_FRAME_PAYLOAD", PipeFrameError.INVALID)
	}
	val out = ByteBuffer.allocate(PIPE_HEADER_SIZE + payloadBytes.size).order(ByteOrder.BIG_ENDIAN)
	out.putInt(PIPE_MAGIC)
	out.putInt(payloadBytes.size)
	out.put(payloadBytes)
	return out.array()
}

/**
 * Incremental frame parser. Feed arbitrary byte chunks from the socket; complete
 * frames come out of [feed]. A corrupted frame raises [PipeFrameError] with
 * [PipeFrameError.fatal] = true — the connection must be dropped.
 */
class FrameParser {
	private val pending = ByteArrayOutputStream()

	/** Feed raw bytes; returns zero or more complete frames. */
	fun feed(chunk: ByteArray): List<PipeFrame> {
		pending.write(chunk, 0, chunk.size)
		val buf = pending.toByteArray()
		val frames = mutableListOf<PipeFrame>()
		var offset = 0
		while (true) {
			if (buf.size - offset < PIPE_HEADER_SIZE) break
			val magic = ByteBuffer.wrap(buf, offset, 4).order(ByteOrder.BIG_ENDIAN).int
			if (magic != PIPE_MAGIC) {
				throw PipeFrameError("bad magic 0x${magic.toString(16)}", PipeFrameError.BAD_MAGIC, true)
			}
			val length = ByteBuffer.wrap(buf, offset + 4, 4).order(ByteOrder.BIG_ENDIAN).int
			if (length > MAX_FRAME_PAYLOAD) {
				throw PipeFrameError("frame length $length exceeds max $MAX_FRAME_PAYLOAD", PipeFrameError.OVERSIZED_LENGTH, true)
			}
			if (buf.size - offset < PIPE_HEADER_SIZE + length) break // wait for more bytes
			val payload = buf.copyOfRange(offset + PIPE_HEADER_SIZE, offset + PIPE_HEADER_SIZE + length)
			offset += PIPE_HEADER_SIZE + length
			frames.add(decodePayload(payload))
		}
		// Keep only the un-consumed tail.
		pending.reset()
		if (offset < buf.size) pending.write(buf, offset, buf.size - offset)
		return frames
	}

	/** Bytes still buffered (partial frame); 0 when idle. */
	val pendingBytes: Int
		get() = pending.size()
}

private fun decodePayload(payload: ByteArray): PipeFrame {
	val text: String =
		try {
			// Kotlin/Java have no fatal UTF-8 decoder; decodeStrict rejects malformed sequences.
			decodeStrictUtf8(payload)
		} catch (e: Exception) {
			throw PipeFrameError("payload is not valid UTF-8", PipeFrameError.INVALID_UTF8, true)
		}
	val element: JsonElement =
		try {
			PipeJson.parseToJsonElement(text)
		} catch (e: Exception) {
			throw PipeFrameError("payload is not valid JSON", PipeFrameError.NON_OBJECT_JSON, true)
		}
	val obj = element as? JsonObject ?: throw PipeFrameError("payload is not a JSON object", PipeFrameError.NON_OBJECT_JSON, true)
	val t = obj["t"]?.jsonPrimitive?.content
	if (t.isNullOrEmpty()) throw PipeFrameError("frame missing 't'", PipeFrameError.MISSING_T, true)
	val seq = obj["seq"]?.jsonPrimitive?.longOrNull
	if (seq == null || !SAFE_INTEGER.contains(seq)) {
		throw PipeFrameError("frame missing valid 'seq'", PipeFrameError.MISSING_SEQ, true)
	}
	return PipeFrame(obj)
}

/** UTF-8 decode that throws on malformed byte sequences (mirrors TextDecoder {fatal:true}). */
private fun decodeStrictUtf8(bytes: ByteArray): String =
	freshFatalDecoder()
		.decode(java.nio.ByteBuffer.wrap(bytes))
		.toString()

private fun freshFatalDecoder(): java.nio.charset.CharsetDecoder {
	val decoder =
		java.nio.charset.StandardCharsets.UTF_8
			.newDecoder()
	decoder.onMalformedInput(java.nio.charset.CodingErrorAction.REPORT)
	decoder.onUnmappableCharacter(java.nio.charset.CodingErrorAction.REPORT)
	return decoder
}
