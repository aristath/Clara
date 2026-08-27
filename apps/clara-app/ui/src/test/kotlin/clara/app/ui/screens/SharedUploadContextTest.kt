package clara.app.ui.screens

import clara.app.system.files.PendingUpload
import clara.app.system.files.RemoteFileSource
import clara.app.system.files.UploadPurpose
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.buildJsonArray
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

	@Test
	fun `voice-note context reports valid recordings where the model detected no speech`() {
		val pending =
			PendingUpload(
				file = File("voice"),
				source = RemoteFileSource.WORKSPACE,
				purpose = UploadPurpose.CHAT,
				path = "Incoming/Android/id/silence.m4a",
				filename = "silence.m4a",
				mimeType = "audio/mp4",
				chatContextSource = "android_voice_note",
				transcribeAudio = true,
			)
		val context =
			externalContextFromUpload(
				pending,
				buildJsonObject {
					put("path", pending.path)
					put("transcriptionStatus", "no_speech")
				},
			)

		assertEquals(
			"Voice note audio available in Clara Files at @/Incoming/Android/id/silence.m4a\n\nNo speech was detected in the recording.",
			context?.text,
		)
	}

	@Test
	fun `screen recording context preserves platform redaction provenance`() {
		val pending =
			PendingUpload(
				file = File("screen"),
				source = RemoteFileSource.WORKSPACE,
				purpose = UploadPurpose.CHAT,
				path = "Incoming/Android/id/Screen recording.mp4",
				filename = "Screen recording.mp4",
				mimeType = "video/mp4",
				chatContextSource = "android_screen_recording",
			)

		val context = externalContextFromUpload(pending, buildJsonObject { put("path", pending.path) })

		assertEquals("android_screen_recording", context?.source)
		assertEquals(
			"Screen recording available in Clara Files at @/Incoming/Android/id/Screen recording.mp4. Android’s secure-content redaction was preserved.",
			context?.text,
		)
	}

	@Test
	fun `meeting context preserves durable audio and ordered time-indexed transcript`() {
		val pending =
			PendingUpload(
				file = File("meeting"),
				source = RemoteFileSource.WORKSPACE,
				purpose = UploadPurpose.CHAT,
				path = "Incoming/Android/id/Product review.m4a",
				filename = "Product review.m4a",
				mimeType = "audio/mp4",
				chatContextSource = "android_meeting_recording",
				transcribeAudio = true,
			)
		val result =
			buildJsonObject {
				put("path", pending.path)
				put("transcript", "First point. Second point.")
				put(
					"segments",
					buildJsonArray {
						add(buildJsonObject { put("startMs", 0); put("endMs", 12_000); put("text", "First point.") })
						add(buildJsonObject { put("startMs", 3_661_000); put("endMs", 3_672_000); put("text", "Second point.") })
					},
				)
			}

		val context = externalContextFromUpload(pending, result)

		assertEquals("android_meeting_recording", context?.source)
		assertEquals("Product review.m4a", context?.label)
		assertEquals(
			"Meeting recording available in Clara Files at @/Incoming/Android/id/Product review.m4a\n\n" +
				"Time-indexed transcript:\n[00:00–00:12] First point.\n[1:01:01–1:01:12] Second point.",
			context?.text,
		)
	}

	@Test
	fun `meeting transcription errors use long-form limits and preserve retry`() {
		val pending =
			PendingUpload(
				file = File("meeting"),
				source = RemoteFileSource.WORKSPACE,
				chatContextSource = "android_meeting_recording",
				transcribeAudio = true,
			)

		assertEquals(
			"This meeting exceeds Clara’s 256 MB transcription limit.",
			uploadFailureMessage(pending, IllegalStateException("audio_size_invalid")),
		)
		assertEquals(
			"Transcription took too long. The meeting recording remains here and can be retried.",
			uploadFailureMessage(pending, IllegalStateException("transcription_timeout")),
		)
	}

	@Test
	fun `voice-note transcription failures remain actionable and retryable`() {
		val pending = PendingUpload(file = File("voice"), source = RemoteFileSource.WORKSPACE, transcribeAudio = true)

		assertEquals(
			"Clara’s speech model is unavailable on the box. The voice note remains here; retry after it is restored.",
			uploadFailureMessage(pending, IllegalStateException("transcription_unavailable")),
		)
		assertEquals(
			"Transcription took too long. The voice note remains here and can be retried.",
			uploadFailureMessage(pending, IllegalStateException("transcription_timeout")),
		)
		assertEquals(
			"This voice note exceeds Clara’s 64 MB transcription limit.",
			uploadFailureMessage(pending, IllegalStateException("audio_size_invalid")),
		)
	}
}
