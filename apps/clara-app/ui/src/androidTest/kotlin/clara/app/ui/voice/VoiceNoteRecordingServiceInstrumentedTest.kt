package clara.app.ui.voice

import android.Manifest
import android.app.NotificationManager
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.media.MediaMetadataRetriever
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import clara.app.ui.files.AndroidChatAttachmentUiActions
import kotlinx.coroutines.runBlocking
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import java.io.File

@RunWith(AndroidJUnit4::class)
class VoiceNoteRecordingServiceInstrumentedTest {
	private val context: Context = ApplicationProvider.getApplicationContext()
	private lateinit var recorder: AndroidVoiceNoteRecorder

	@Before
	fun setUp() {
		grant(Manifest.permission.RECORD_AUDIO)
		grant(Manifest.permission.POST_NOTIFICATIONS)
		context.stopService(Intent(context, VoiceNoteRecordingService::class.java))
		File(context.filesDir, VoiceNoteCaptureStore.DIRECTORY).deleteRecursively()
		recorder = AndroidVoiceNoteRecorder(context)
		recorder.discard()
		waitFor { recorder.state.value is VoiceNoteState.Idle }
	}

	@After
	fun tearDown() {
		recorder.discard()
		waitFor { recorder.state.value is VoiceNoteState.Idle }
		context.stopService(Intent(context, VoiceNoteRecordingService::class.java))
		File(context.filesDir, VoiceNoteCaptureStore.DIRECTORY).deleteRecursively()
	}

	@Test
	fun recordsPausesResumesFinalizesAndPublishesPrivateAudio() {
		recorder.start()
		waitFor { recorder.state.value is VoiceNoteState.Recording }
		Thread.sleep(700)

		recorder.pause()
		waitFor { (recorder.state.value as? VoiceNoteState.Recording)?.paused == true }
		val pausedAt = (recorder.state.value as VoiceNoteState.Recording).elapsedMs
		Thread.sleep(300)
		assertTrue((recorder.state.value as VoiceNoteState.Recording).elapsedMs - pausedAt < 150)

		recorder.resume()
		waitFor { (recorder.state.value as? VoiceNoteState.Recording)?.paused == false }
		Thread.sleep(600)
		recorder.finish()
		waitFor(10_000) { recorder.state.value is VoiceNoteState.Ready }

		val note = (recorder.state.value as VoiceNoteState.Ready).note
		assertTrue(note.durationMs >= 1_000)
		assertTrue(note.file.isFile && note.sizeBytes > 0)
		val uri = recorder.contentUri(note)
		assertEquals("content", uri.scheme)
		assertTrue(context.contentResolver.openInputStream(uri)!!.use { it.read() >= 0 })
		assertTrue(context.contentResolver.getType(uri)?.startsWith("audio/") == true)
		val attachmentActions = AndroidChatAttachmentUiActions(context)
		val staged = runBlocking { attachmentActions.stageVoiceNote(uri) }
		assertEquals("audio/mp4", staged.mimeType)
		assertEquals("android_voice_note", staged.chatContextSource)
		assertTrue(staged.transcribeAudio)
		runBlocking { attachmentActions.discardUpload(staged.uploadId) }
		val metadata = MediaMetadataRetriever()
		try {
			metadata.setDataSource(note.file.absolutePath)
			assertNotNull(metadata.extractMetadata(MediaMetadataRetriever.METADATA_KEY_DURATION))
		} finally {
			metadata.release()
		}
		assertNotNull(context.getSystemService(NotificationManager::class.java).getNotificationChannel("clara_voice_notes"))

		recorder.discard()
		waitFor { recorder.state.value is VoiceNoteState.Idle }
		assertTrue(!note.file.exists())
	}

	@Test
	fun rejectedReadyDiscardStaysVisibleAndCanBeRetried() {
		val store = VoiceNoteCaptureStore(context)
		val target = store.prepare()
		target.partialFile.writeBytes(ByteArray(2_048))
		val note = store.finish(target, 1_000)
		VoiceNoteRecordingService.resetState()
		recorder.restore()
		waitFor { recorder.state.value is VoiceNoteState.Ready }

		AndroidVoiceNoteRecorder(context) { false }.discard()

		val failed = recorder.state.value as VoiceNoteState.Failed
		assertEquals(note.id, failed.retainedId)
		assertTrue(note.file.exists())
		AndroidVoiceNoteRecorder(context, store::discard).discard()
		waitFor { recorder.state.value is VoiceNoteState.Idle }
		assertTrue(!note.file.exists())
	}

	private fun grant(permission: String) {
		if (context.checkSelfPermission(permission) == PackageManager.PERMISSION_GRANTED) return
		InstrumentationRegistry.getInstrumentation().uiAutomation
			.executeShellCommand("pm grant ${context.packageName} $permission")
			.close()
		waitFor { context.checkSelfPermission(permission) == PackageManager.PERMISSION_GRANTED }
	}

	private fun waitFor(
		timeoutMs: Long = 5_000,
		condition: () -> Boolean,
	) {
		val deadline = System.currentTimeMillis() + timeoutMs
		while (!condition()) {
			if (System.currentTimeMillis() >= deadline) error("Condition timed out; state=${recorder.state.value}")
			Thread.sleep(25)
		}
	}
}
