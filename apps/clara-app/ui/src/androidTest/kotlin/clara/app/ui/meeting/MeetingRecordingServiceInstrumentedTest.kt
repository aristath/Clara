package clara.app.ui.meeting

import android.Manifest
import android.app.NotificationManager
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.media.MediaMetadataRetriever
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import clara.app.system.files.AudioTranscriptionProfile
import clara.app.ui.files.AndroidChatAttachmentUiActions
import kotlinx.coroutines.runBlocking
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import java.io.File

@RunWith(AndroidJUnit4::class)
class MeetingRecordingServiceInstrumentedTest {
	private val context: Context = ApplicationProvider.getApplicationContext()
	private lateinit var recorder: AndroidMeetingRecorder

	@Before
	fun setUp() {
		grant(Manifest.permission.RECORD_AUDIO)
		grant(Manifest.permission.POST_NOTIFICATIONS)
		context.stopService(Intent(context, MeetingRecordingService::class.java))
		File(context.filesDir, MeetingRecordingStore.DIRECTORY).deleteRecursively()
		MeetingRecordingService.resetState()
		recorder = AndroidMeetingRecorder(context)
		waitFor { recorder.state.value is MeetingRecordingState.Idle }
	}

	@After
	fun tearDown() {
		recorder.discard()
		waitFor { recorder.state.value is MeetingRecordingState.Idle }
		context.stopService(Intent(context, MeetingRecordingService::class.java))
		File(context.filesDir, MeetingRecordingStore.DIRECTORY).deleteRecursively()
	}

	@Test
	fun serviceIsPrivateAndUsesVisibleMicrophoneForegroundType() {
		val service =
			context.packageManager.getServiceInfo(
				ComponentName(context, MeetingRecordingService::class.java),
				PackageManager.ComponentInfoFlags.of(0),
			)

		assertFalse(service.exported)
		assertEquals(ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE, service.foregroundServiceType)
	}

	@Test
	fun recordsCheckpointsPausesFinalizesPreviewsAndStagesMeetingProfile() {
		recorder.start("Instrumented design review")
		waitFor { recorder.state.value is MeetingRecordingState.Recording }
		Thread.sleep(750)

		recorder.pause()
		waitFor { (recorder.state.value as? MeetingRecordingState.Recording)?.paused == true }
		val paused = recorder.state.value as MeetingRecordingState.Recording
		assertTrue(paused.savedThroughMs >= MeetingRecordingStore.MIN_SEGMENT_MS)
		val pausedAt = paused.elapsedMs
		Thread.sleep(300)
		assertTrue((recorder.state.value as MeetingRecordingState.Recording).elapsedMs - pausedAt < 150)

		recorder.resume()
		waitFor { (recorder.state.value as? MeetingRecordingState.Recording)?.paused == false }
		Thread.sleep(650)
		recorder.finish()
		waitFor(15_000) { recorder.state.value is MeetingRecordingState.Ready }

		val recording = (recorder.state.value as MeetingRecordingState.Ready).recording
		assertEquals("Instrumented design review", recording.title)
		assertEquals("Instrumented design review.m4a", recording.filename)
		assertTrue(recording.durationMs >= 1_000)
		assertTrue(recording.file.isFile && recording.sizeBytes > 0L)
		val uri = recorder.contentUri(recording)
		assertEquals("content", uri.scheme)
		assertTrue(context.contentResolver.openInputStream(uri)!!.use { it.read() >= 0 })

		val metadata = MediaMetadataRetriever()
		try {
			metadata.setDataSource(recording.file.absolutePath)
			assertNotNull(metadata.extractMetadata(MediaMetadataRetriever.METADATA_KEY_DURATION))
		} finally {
			metadata.release()
		}

		val staged = runBlocking { AndroidChatAttachmentUiActions(context).stageMeetingRecording(uri, recording.filename) }
		assertEquals("audio/mp4", staged.mimeType)
		assertEquals("android_meeting_recording", staged.chatContextSource)
		assertEquals(AudioTranscriptionProfile.MEETING, staged.transcriptionProfile)
		assertEquals(recording.filename, staged.filename)
		assertTrue(staged.transcribeAudio)
		runBlocking { AndroidChatAttachmentUiActions(context).discardUpload(staged.uploadId) }
		assertNotNull(context.getSystemService(NotificationManager::class.java).getNotificationChannel(MeetingRecordingService.CHANNEL_ID))
	}

	@Test
	fun completedCheckpointRecoversAfterServiceInterruption() {
		recorder.start("Recovery meeting")
		waitFor { recorder.state.value is MeetingRecordingState.Recording }
		Thread.sleep(1_200)
		recorder.pause()
		waitFor { (recorder.state.value as? MeetingRecordingState.Recording)?.paused == true }

		context.stopService(Intent(context, MeetingRecordingService::class.java))
		waitFor { (recorder.state.value as? MeetingRecordingState.Failed)?.recoverable == true }
		MeetingRecordingService.resetState()
		recorder.restore()
		waitFor(15_000) { recorder.state.value is MeetingRecordingState.Ready }

		val recovered = (recorder.state.value as MeetingRecordingState.Ready).recording
		assertEquals("Recovery meeting", recovered.title)
		assertTrue(recovered.file.isFile)
		assertTrue(recovered.durationMs >= MeetingRecordingStore.MIN_SEGMENT_MS)
	}

	@Test
	fun rejectedReadyDiscardStaysVisibleAndCanBeRetried() {
		val store = MeetingRecordingStore(context)
		val meeting = store.prepare("Discard recovery")
		val segment = store.prepareSegment(meeting)
		segment.partialFile.writeBytes(ByteArray(2_048))
		store.finishSegment(segment, 1_000)
		val recoverable = store.beginFinalization(meeting)
		val recording = store.publish(recoverable.target, store.mergedPartial(meeting).apply { writeBytes(ByteArray(2_048)) })
		MeetingRecordingService.resetState()
		recorder.restore()
		waitFor { recorder.state.value is MeetingRecordingState.Ready }

		AndroidMeetingRecorder(context) { false }.discard()

		val failed = recorder.state.value as MeetingRecordingState.Failed
		assertEquals(recording.id, failed.meetingId)
		assertFalse(failed.recoverable)
		assertTrue(recording.file.exists())
		AndroidMeetingRecorder(context, store::discard).discard()
		waitFor { recorder.state.value is MeetingRecordingState.Idle }
		assertTrue(!recording.file.exists())
	}

	private fun grant(permission: String) {
		if (context.checkSelfPermission(permission) == PackageManager.PERMISSION_GRANTED) return
		InstrumentationRegistry.getInstrumentation().uiAutomation
			.executeShellCommand("pm grant ${context.packageName} $permission")
			.close()
		waitFor { context.checkSelfPermission(permission) == PackageManager.PERMISSION_GRANTED }
	}

	private fun waitFor(timeoutMs: Long = 5_000, condition: () -> Boolean) {
		val deadline = System.currentTimeMillis() + timeoutMs
		while (!condition()) {
			if (System.currentTimeMillis() >= deadline) error("Condition timed out; state=${recorder.state.value}")
			Thread.sleep(25)
		}
	}
}
