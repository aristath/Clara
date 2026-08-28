package clara.app.system.files

import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.async
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.io.TempDir
import java.io.ByteArrayOutputStream
import java.io.RandomAccessFile
import java.nio.file.Path
import java.security.MessageDigest
import java.util.Base64
import kotlin.test.assertContentEquals
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertNull
import kotlin.test.assertTrue

class PipeFileUploadTest {
	@TempDir
	lateinit var temporary: Path

	@Test
	fun `resumes at durable offset and waits for every chunk ack`() =
		runTest {
			val bytes = ByteArray(500_123) { (it % 251).toByte() }
			val file = temporary.resolve("large.bin").toFile().also { it.writeBytes(bytes) }
			val resumedAt = 100_000
			val received = ByteArrayOutputStream().also { it.write(bytes, 0, resumedAt) }
			val progress = mutableListOf<Long>()
			val upload =
				PipeFileUpload { frame ->
					when (frame.type()) {
						"file.put" -> {
							assertEquals(bytes.size.toLong(), frame.long("sizeBytes"))
							assertEquals(sha256(bytes), frame.string("fileSha256"))
							ack(frame, resumedAt.toLong())
						}

						"file.put.chunk" -> {
							val offset = frame.long("offset")!!.toInt()
							assertEquals(received.size(), offset)
							val chunk = Base64.getDecoder().decode(frame.string("data"))
							assertTrue(chunk.size <= PipeFileUpload.CHUNK_BYTES)
							received.write(chunk)
							ack(frame, received.size().toLong(), complete = frame.boolean("final"))
						}

						else -> error("unexpected frame")
					}
				}
			val pending = PendingUpload(file = file, source = RemoteFileSource.WORKSPACE, path = "uploads/large.bin")

			val result = upload.upload(pending) { sent, _ -> progress += sent }

			assertEquals(pending.uploadId, result.uploadId)
			assertContentEquals(bytes, received.toByteArray())
			assertEquals(resumedAt.toLong(), progress.first())
			assertEquals(bytes.size.toLong(), progress.last())
		}

	@Test
	fun `checksum rejection retries once from zero with the same upload id`() =
		runTest {
			val bytes = "retry me".toByteArray()
			val file = temporary.resolve("retry.txt").toFile().also { it.writeBytes(bytes) }
			var finalAttempts = 0
			val offsets = mutableListOf<Long>()
			val upload =
				PipeFileUpload { frame ->
					when (frame.type()) {
						"file.put" -> ack(frame, 0)
						"file.put.chunk" -> {
							offsets += frame.long("offset")!!
							finalAttempts += 1
							if (finalAttempts == 1) {
								buildJsonObject {
									put("t", "file.put.reject")
									put("uploadId", frame.string("uploadId")!!)
									put("reason", "checksum_mismatch")
									put("nextOffset", 0)
								}
							} else {
								ack(frame, bytes.size.toLong(), complete = true)
							}
						}

						else -> error("unexpected frame")
					}
				}

			upload.upload(PendingUpload(file = file, source = RemoteFileSource.WORKSPACE, path = "retry.txt"))

			assertEquals(listOf(0L, 0L), offsets)
		}

	@Test
	fun `explicit cancel is acknowledged and local size limits fail before network`() =
		runTest {
			val seen = mutableListOf<String>()
			val upload =
				PipeFileUpload { frame ->
					seen += frame.type()
					ack(frame, 0, cancelled = true)
				}
			assertNull(upload.cancel("11111111-2222-4333-8444-555555555555"))
			assertEquals(listOf("file.put.cancel"), seen)

			val oversized = temporary.resolve("huge.png").toFile()
			RandomAccessFile(oversized, "rw").use { it.setLength(32L * 1024 * 1024 + 1) }
			val error =
				assertFailsWith<FileUploadException> {
					upload.upload(PendingUpload(file = oversized, source = RemoteFileSource.ASSET, mimeType = "image/png"))
				}
			assertEquals("file_too_large", error.reason)
			assertEquals(listOf("file.put.cancel"), seen)
		}

	@Test
	fun `cancel returns the authenticated result when final publication already won`() =
		runTest {
			val result = buildJsonObject { put("path", "documents/already-finished.txt") }
			val upload = PipeFileUpload { frame -> ack(frame, 42, complete = true, result = result) }

			val completed = upload.cancel("11111111-2222-4333-8444-555555555555")

			assertEquals(result, completed?.result)
		}

	@Test
	fun `voice-note upload requests box transcription without changing ordinary uploads`() =
		runTest {
			val file = temporary.resolve("voice.m4a").toFile().also { it.writeBytes(byteArrayOf(1, 2, 3)) }
			val initialFrames = mutableListOf<JsonObject>()
			val upload =
				PipeFileUpload { frame ->
					if (frame.type() == "file.put") initialFrames += frame
					ack(frame, if (frame.type() == "file.put.chunk") 3 else 0, complete = frame.type() == "file.put.chunk")
				}

			upload.upload(
				PendingUpload(
					file = file,
					source = RemoteFileSource.WORKSPACE,
					path = "Incoming/Android/voice.m4a",
					mimeType = "audio/mp4",
					transcribeAudio = true,
					transcriptionProfile = AudioTranscriptionProfile.VOICE_NOTE,
				),
			)

			assertTrue(initialFrames.single().boolean("transcribeAudio"))
			assertEquals("voice_note", initialFrames.single().string("transcriptionProfile"))
		}

	@Test
	fun `meeting upload sends its immutable long-form transcription profile`() =
		runTest {
			val file = temporary.resolve("meeting.m4a").toFile().also { it.writeBytes(byteArrayOf(1, 2, 3)) }
			val initialFrames = mutableListOf<JsonObject>()
			val upload =
				PipeFileUpload { frame ->
					if (frame.type() == "file.put") initialFrames += frame
					ack(frame, if (frame.type() == "file.put.chunk") 3 else 0, complete = frame.type() == "file.put.chunk")
				}

			upload.upload(
				PendingUpload(
					file = file,
					source = RemoteFileSource.WORKSPACE,
					path = "Incoming/Android/meeting.m4a",
					mimeType = "audio/mp4",
					transcribeAudio = true,
					transcriptionProfile = AudioTranscriptionProfile.MEETING,
				),
			)

			assertEquals("meeting", initialFrames.single().string("transcriptionProfile"))
		}

	@Test
	fun `reports the final bytes while box transcription is still running`() =
		runTest {
			val bytes = ByteArray(1_024) { 4 }
			val file = temporary.resolve("voice-progress.m4a").toFile().also { it.writeBytes(bytes) }
			val finalStarted = CompletableDeferred<Unit>()
			val releaseFinal = CompletableDeferred<Unit>()
			val progress = mutableListOf<Long>()
			val upload =
				PipeFileUpload { frame ->
					if (frame.type() == "file.put.chunk") {
						finalStarted.complete(Unit)
						releaseFinal.await()
						ack(frame, bytes.size.toLong(), complete = true)
					} else {
						ack(frame, 0)
					}
				}
			val pending =
				PendingUpload(
					file = file,
					source = RemoteFileSource.WORKSPACE,
					path = "Incoming/Android/voice-progress.m4a",
					mimeType = "audio/mp4",
					transcribeAudio = true,
				)

			val result = async { upload.upload(pending) { sent, _ -> progress += sent } }
			finalStarted.await()

			assertEquals(bytes.size.toLong(), progress.last())
			releaseFinal.complete(Unit)
			result.await()
		}

	private fun ack(
		request: JsonObject,
		nextOffset: Long,
		complete: Boolean = false,
		cancelled: Boolean = false,
		result: JsonObject = buildJsonObject { put("ok", true) },
	) = buildJsonObject {
		put("t", "file.put.ack")
		put("uploadId", request.string("uploadId")!!)
		put("nextOffset", nextOffset)
		if (complete) {
			put("complete", true)
			put("result", result)
		}
		if (cancelled) put("cancelled", true)
	}

	private fun sha256(bytes: ByteArray): String =
		MessageDigest.getInstance("SHA-256").digest(bytes).joinToString("") { "%02x".format(it) }
}

private fun JsonObject.type(): String = getValue("t").jsonPrimitive.content

private fun JsonObject.string(key: String): String? = (this[key] as? JsonPrimitive)?.content

private fun JsonObject.long(key: String): Long? = string(key)?.toLongOrNull()

private fun JsonObject.boolean(key: String): Boolean = string(key)?.toBooleanStrictOrNull() ?: false
