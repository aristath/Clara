package clara.app.system.files

import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import org.junit.jupiter.api.io.TempDir
import java.io.ByteArrayInputStream
import java.io.File
import java.io.InputStream
import kotlin.test.Test
import kotlin.test.assertContentEquals
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class LocalUploadStoreTest {
	@TempDir
	lateinit var temporary: File

	@Test
	fun `stages sanitizes persists and discards a document`() =
		runTest {
			val bytes = "private document".toByteArray()
			val source = FakeDocuments(UploadDocument(" notes/private.txt ", "text/plain", bytes.size.toLong()), bytes)
			val store = LocalUploadStore(temporary, source)

			val staged = store.stageUri("content://notes/1", RemoteFileSource.WORKSPACE, "notes/private.txt")

			assertEquals("notes_private.txt", staged.filename)
			assertEquals("text/plain", staged.mimeType)
			assertContentEquals(bytes, staged.file.readBytes())
			assertEquals(listOf(staged), store.pending())
			assertTrue(store.discard(staged.uploadId))
			assertFalse(staged.file.parentFile!!.exists())
		}

	@Test
	fun `committed discard survives deletion failure and blocks upload recovery`() =
		runTest {
			val bytes = "private document".toByteArray()
			val source = FakeDocuments(UploadDocument("private.txt", "text/plain", bytes.size.toLong()), bytes)
			val store = LocalUploadStore(temporary, source)
			val staged = store.stageUri("content://notes/1", RemoteFileSource.WORKSPACE, "private.txt")
			val blocked = LocalUploadStore(temporary, source, deleteTree = { false })

			assertFalse(blocked.discard(staged.uploadId))
			val restored = blocked.pending().single()
			assertEquals(staged.uploadId, restored.uploadId)
			assertEquals(staged.filename, restored.filename)
			assertTrue(restored.discardPending)
			assertTrue(File(temporary, ".delete-${staged.uploadId}.json").isFile)

			assertTrue(LocalUploadStore(temporary, source).discard(staged.uploadId))
			assertTrue(LocalUploadStore(temporary, source).pending().isEmpty())
			assertFalse(File(temporary, staged.uploadId).exists())
		}

	@Test
	fun `cancellation intent survives store recreation without deleting recovery bytes`() =
		runTest {
			val bytes = "private document".toByteArray()
			val source = FakeDocuments(UploadDocument("cancel.txt", "text/plain", bytes.size.toLong()), bytes)
			val store = LocalUploadStore(temporary, source)
			val staged = store.stageUri("content://notes/cancel", RemoteFileSource.WORKSPACE, "cancel.txt")

			store.markCancellationPending(staged.uploadId)

			val restored = LocalUploadStore(temporary, source).pending().single()
			assertTrue(restored.cancelPending)
			assertFalse(restored.discardPending)
			assertContentEquals(bytes, restored.file.readBytes())
		}

	@Test
	fun `external tombstone retries after a partial delete removes upload metadata`() =
		runTest {
			val bytes = "private document".toByteArray()
			val source = FakeDocuments(UploadDocument("partial.txt", "text/plain", bytes.size.toLong()), bytes)
			val staged = LocalUploadStore(temporary, source).stageUri("content://notes/partial", RemoteFileSource.WORKSPACE, "partial.txt")
			val partialDelete: (File) -> Boolean = { directory ->
				directory.listFiles()?.forEach(File::delete)
				false
			}
			val blocked = LocalUploadStore(temporary, source, deleteTree = partialDelete)

			assertFalse(blocked.discard(staged.uploadId))
			val restored = blocked.pending().single()
			assertEquals("partial.txt", restored.filename)
			assertTrue(restored.discardPending)
			assertFalse(restored.file.exists())

			assertTrue(LocalUploadStore(temporary, source).discard(staged.uploadId))
			assertTrue(LocalUploadStore(temporary, source).pending().isEmpty())
		}

	@Test
	fun `failed deletion commit leaves the upload queued and transferable`() =
		runTest {
			val bytes = "private document".toByteArray()
			val source = FakeDocuments(UploadDocument("queued.txt", "text/plain", bytes.size.toLong()), bytes)
			val store = LocalUploadStore(temporary, source)
			val staged = store.stageUri("content://notes/queued", RemoteFileSource.WORKSPACE, "queued.txt")
			File(temporary, ".delete-${staged.uploadId}.json.part").apply {
				mkdir()
				File(this, "blocker").writeText("occupied")
			}

			val error = assertFailsWith<LocalUploadException> { store.discard(staged.uploadId) }

			assertEquals("discard_commit_failed", error.reason)
			val retained = store.pending().single { it.uploadId == staged.uploadId }
			assertFalse(retained.discardPending)
			assertContentEquals(bytes, retained.file.readBytes())
		}

	@Test
	fun `rejects declared oversized asset without opening it`() =
		runTest {
			val source = FakeDocuments(UploadDocument("large.png", "image/png", 32L * 1024 * 1024 + 1), byteArrayOf())
			val store = LocalUploadStore(temporary, source)

			val error = assertFailsWith<LocalUploadException> {
				store.stageUri("content://images/large", RemoteFileSource.ASSET)
			}

			assertEquals("file_too_large", error.reason)
			assertEquals(0, source.openCount)
			assertTrue(temporary.listFiles().isNullOrEmpty())
		}

	@Test
	fun `keeps chat and artifact upload recovery queues separate`() =
		runTest {
			val source = FakeDocuments(UploadDocument("photo.png", "image/png", 3), byteArrayOf(1, 2, 3))
			val store = LocalUploadStore(temporary, source)

			val chat = store.stageUri("content://images/chat", RemoteFileSource.ASSET, purpose = UploadPurpose.CHAT)
			val artifact = store.stageUri("content://images/artifact", RemoteFileSource.ASSET)

			assertEquals(UploadPurpose.CHAT, chat.purpose)
			assertEquals(UploadPurpose.ARTIFACT, artifact.purpose)
			assertEquals(setOf(chat, artifact), store.pending().toSet())
		}

	@Test
	fun `phone-folder upload purpose survives store recreation`() =
		runTest {
			val source = FakeDocuments(UploadDocument("phone.txt", "text/plain", 3), byteArrayOf(1, 2, 3))
			val store = LocalUploadStore(temporary, source)

			val staged =
				store.stageInWorkspaceUri(
					"content://phone/notes",
					"Phone imports",
					purpose = UploadPurpose.PHONE_FOLDER,
				)

			val restored = LocalUploadStore(temporary, source).pending().single()
			assertEquals(staged.uploadId, restored.uploadId)
			assertEquals(UploadPurpose.PHONE_FOLDER, restored.purpose)
			assertEquals("Phone imports/phone.txt", restored.path)
		}

	@Test
	fun `rejects a workspace document without destination path`() =
		runTest {
			val source = FakeDocuments(UploadDocument("notes.txt", "text/plain", 1), byteArrayOf(1))
			val store = LocalUploadStore(temporary, source)

			val error = assertFailsWith<LocalUploadException> {
				store.stageUri("content://notes/1", RemoteFileSource.WORKSPACE)
			}

			assertEquals("path_required", error.reason)
			assertEquals(0, source.inspectCount)
		}

	@Test
	fun `derives workspace destination from folder and sanitized document name`() =
		runTest {
			val source = FakeDocuments(UploadDocument(" report/final.md ", "text/markdown", 2), byteArrayOf(1, 2))
			val store = LocalUploadStore(temporary, source)

			val pending = store.stageInWorkspaceUri("content://notes/report", "@/notes")

			assertEquals("report_final.md", pending.filename)
			assertEquals("notes/report_final.md", pending.path)
		}

	@Test
	fun `stages a shared document in the chat recovery queue without replacing workspace semantics`() =
		runTest {
			val source = FakeDocuments(UploadDocument("agenda.ics", "text/calendar", 2), byteArrayOf(1, 2))
			val store = LocalUploadStore(temporary, source)

			val pending =
				store.stageInWorkspaceUri(
					"content://calendar/agenda",
					"Incoming/Android",
					purpose = UploadPurpose.CHAT,
				)

			assertEquals(RemoteFileSource.WORKSPACE, pending.source)
			assertEquals(UploadPurpose.CHAT, pending.purpose)
			assertEquals("Incoming/Android/agenda.ics", pending.path)
			assertEquals(listOf(pending), store.pending())
		}

	@Test
	fun `gives repeated incoming documents collision proof workspace paths`() =
		runTest {
			val source = FakeDocuments(UploadDocument("contact.vcf", "text/vcard", 2), byteArrayOf(1, 2))
			val store = LocalUploadStore(temporary, source)

			val first = store.stageIncomingWorkspaceUri("content://contacts/1")
			val second = store.stageIncomingWorkspaceUri("content://contacts/1")

			assertTrue(first.path!!.startsWith("Incoming/Android/${first.uploadId}/"))
			assertTrue(second.path!!.startsWith("Incoming/Android/${second.uploadId}/"))
			assertTrue(first.path != second.path)
			assertEquals(UploadPurpose.CHAT, first.purpose)
		}

	@Test
	fun `voice-note intent survives the durable chat upload queue`() =
		runTest {
			val source = FakeDocuments(UploadDocument("Voice note.m4a", "audio/mp4", 4), byteArrayOf(1, 2, 3, 4))
			val store = LocalUploadStore(temporary, source)

			val pending =
				store.stageIncomingWorkspaceUri(
					"content://clara/voice-note",
					chatContextSource = "android_voice_note",
					transcribeAudio = true,
				)
			val restored = store.pending().single()

			assertEquals("android_voice_note", pending.chatContextSource)
			assertTrue(pending.transcribeAudio)
			assertEquals(AudioTranscriptionProfile.VOICE_NOTE, restored.transcriptionProfile)
			assertEquals(pending, restored)
		}

	@Test
	fun `chat owner and completed server receipt survive process recreation`() =
		runTest {
			val source = FakeDocuments(UploadDocument("photo.png", "image/png", 3), byteArrayOf(1, 2, 3))
			val store = LocalUploadStore(temporary, source)
			val staged =
				store.stageUri(
					"content://images/chat",
					RemoteFileSource.ASSET,
					purpose = UploadPurpose.CHAT,
					chatSessionId = "session-42",
				)
			val result = buildJsonObject { put("assetId", "asset-9") }

			store.markCompleted(staged.uploadId, result)
			val restored = LocalUploadStore(temporary, source).pending().single()

			assertEquals("session-42", restored.chatSessionId)
			assertTrue(restored.chatTargetAssigned)
			assertEquals(result, restored.completedResult)
			assertTrue(restored.completedAtMs != null)
		}

	@Test
	fun `meeting profile and reviewed filename survive durable staging`() =
		runTest {
			val source = FakeDocuments(UploadDocument("recording.m4a", "audio/mp4", 4), byteArrayOf(1, 2, 3, 4))
			val store = LocalUploadStore(temporary, source)

			val pending =
				store.stageIncomingWorkspaceUri(
					"content://clara/meeting",
					chatContextSource = "android_meeting_recording",
					transcribeAudio = true,
					transcriptionProfile = AudioTranscriptionProfile.MEETING,
					declaredFilename = "Design review.m4a",
				)

			assertEquals("Design review.m4a", pending.filename)
			assertTrue(pending.path!!.endsWith("/Design review.m4a"))
			assertEquals(AudioTranscriptionProfile.MEETING, store.pending().single().transcriptionProfile)
		}

	@Test
	fun `transcription intent rejects non-audio content before copying`() =
		runTest {
			val source = FakeDocuments(UploadDocument("notes.txt", "text/plain", 4), byteArrayOf(1, 2, 3, 4))
			val store = LocalUploadStore(temporary, source)

			val error =
				assertFailsWith<LocalUploadException> {
					store.stageIncomingWorkspaceUri("content://clara/text", transcribeAudio = true)
				}

			assertEquals("invalid_transcription_source", error.reason)
			assertEquals(0, source.openCount)
		}

	@Test
	fun `workspace picker rejects escaping destination folder before reading`() =
		runTest {
			val source = FakeDocuments(UploadDocument("secret.txt", "text/plain", 1), byteArrayOf(1))
			val store = LocalUploadStore(temporary, source)

			val error = assertFailsWith<LocalUploadException> {
				store.stageInWorkspaceUri("content://notes/secret", "../private")
			}

			assertEquals("invalid_workspace_directory", error.reason)
			assertEquals(0, source.inspectCount)
		}

	@Test
	fun `invalid metadata is ignored when restoring pending uploads`() =
		runTest {
			val directory = File(temporary, "not-an-upload").apply { mkdirs() }
			File(directory, "upload.json").writeText("{}")
			File(directory, "content").writeText("secret")

			assertTrue(LocalUploadStore(temporary, FakeDocuments()).pending().isEmpty())
		}

	private class FakeDocuments(
		private val document: UploadDocument = UploadDocument("upload.bin", null, 0),
		private val bytes: ByteArray = byteArrayOf(),
	) : UploadDocumentSource {
		var inspectCount = 0
		var openCount = 0

		override fun inspect(uri: String): UploadDocument {
			inspectCount += 1
			return document
		}

		override fun open(uri: String): InputStream {
			openCount += 1
			return ByteArrayInputStream(bytes)
		}
	}
}
