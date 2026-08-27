package clara.app.ui.screens

import clara.app.system.files.PendingUpload
import clara.app.system.files.RemoteFileSource
import clara.app.system.files.UploadPurpose
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Test
import java.io.File

class SharedUploadContextTest {
	@Test
	fun `turns a completed shared document upload into durable untrusted file context`() {
		val pending =
			PendingUpload(
				file = File("content"),
				source = RemoteFileSource.WORKSPACE,
				purpose = UploadPurpose.CHAT,
				path = "Incoming/Android/id/agenda.ics",
				filename = "agenda.ics",
				mimeType = "text/calendar",
			)
		val context =
			externalContextFromUpload(
				pending,
				buildJsonObject { put("path", pending.path) },
				capturedAt = 123,
			)

		checkNotNull(context)
		assertEquals("android_share", context.source)
		assertEquals("agenda.ics", context.label)
		assertEquals("@/Incoming/Android/id/agenda.ics", context.uri)
		assertEquals("Shared text/calendar file available in Clara Files at @/Incoming/Android/id/agenda.ics", context.text)
	}

	@Test
	fun `does not reinterpret image or ordinary workspace uploads as shared context`() {
		val result = buildJsonObject { put("path", "Incoming/file") }
		assertNull(
			externalContextFromUpload(
				PendingUpload(file = File("image"), source = RemoteFileSource.ASSET, purpose = UploadPurpose.CHAT),
				result,
			),
		)
		assertNull(
			externalContextFromUpload(
				PendingUpload(file = File("file"), source = RemoteFileSource.WORKSPACE, purpose = UploadPurpose.WORKSPACE),
				result,
			),
		)
	}

	@Test
	fun `labels a voice note and includes the box transcript beside its durable audio path`() {
		val pending =
			PendingUpload(
				file = File("voice"),
				source = RemoteFileSource.WORKSPACE,
				purpose = UploadPurpose.CHAT,
				path = "Incoming/Android/id/Voice note.m4a",
				filename = "Voice note.m4a",
				mimeType = "audio/mp4",
				chatContextSource = "android_voice_note",
				transcribeAudio = true,
			)

		val context =
			externalContextFromUpload(
				pending,
				buildJsonObject {
					put("path", pending.path)
					put("transcript", "Remember to call Maria tomorrow.")
				},
			)

		checkNotNull(context)
		assertEquals("android_voice_note", context.source)
		assertEquals("Voice note.m4a", context.label)
		assertEquals(
			"Voice note audio available in Clara Files at @/Incoming/Android/id/Voice note.m4a\n\n" +
				"Transcript:\nRemember to call Maria tomorrow.",
			context.text,
		)
	}
}
