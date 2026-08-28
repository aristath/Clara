package clara.app.ui.screen

import android.Manifest
import android.app.Activity
import android.app.NotificationManager
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.ComponentName
import android.content.pm.ServiceInfo
import android.media.MediaMetadataRetriever
import androidx.test.core.app.ActivityScenario
import androidx.test.core.app.ApplicationProvider
import androidx.test.platform.app.InstrumentationRegistry
import androidx.test.uiautomator.By
import androidx.test.uiautomator.UiDevice
import androidx.test.uiautomator.Until
import clara.app.ui.files.AndroidChatAttachmentUiActions
import kotlinx.coroutines.runBlocking
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import java.io.File

class ScreenRecordingServiceInstrumentedTest {
	private val context: Context = ApplicationProvider.getApplicationContext()
	private val instrumentation = InstrumentationRegistry.getInstrumentation()
	private val device = UiDevice.getInstance(instrumentation)
	private lateinit var recorder: AndroidScreenRecorder

	@Before
	fun setUp() {
		grant(Manifest.permission.POST_NOTIFICATIONS)
		context.stopService(Intent(context, ScreenRecordingService::class.java))
		File(context.filesDir, ScreenRecordingStore.DIRECTORY).deleteRecursively()
		recorder = AndroidScreenRecorder(context)
		recorder.discard()
		waitFor { recorder.state.value is ScreenRecordingState.Idle }
	}

	@After
	fun tearDown() {
		recorder.discard()
		waitFor { recorder.state.value is ScreenRecordingState.Idle }
		context.stopService(Intent(context, ScreenRecordingService::class.java))
		File(context.filesDir, ScreenRecordingStore.DIRECTORY).deleteRecursively()
	}

	@Test
	fun manifestKeepsProjectionComponentsPrivateAndUsesTheRequiredForegroundType() {
		val manager = context.packageManager
		val service = manager.getServiceInfo(ComponentName(context, ScreenRecordingService::class.java), PackageManager.ComponentInfoFlags.of(0))
		val activity = manager.getActivityInfo(ComponentName(context, ScreenProjectionRequestActivity::class.java), PackageManager.ComponentInfoFlags.of(0))
		assertTrue(!service.exported)
		assertEquals(ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION, service.foregroundServiceType)
		assertTrue(!activity.exported)
		assertEquals(PackageManager.PERMISSION_GRANTED, manager.checkPermission(Manifest.permission.FOREGROUND_SERVICE_MEDIA_PROJECTION, context.packageName))
	}

	@Test
	fun cancellingAndroidConsentCreatesNoRecordingOrGrant() {
		ActivityScenario.launch<ScreenProjectionRequestActivity>(Intent(context, ScreenProjectionRequestActivity::class.java)).use {
			assertTrue(device.wait(Until.hasObject(By.textContains("Share")), 8_000))
			device.pressBack()
			waitFor { recorder.state.value is ScreenRecordingState.Idle }
		}
		assertTrue(File(context.filesDir, ScreenRecordingStore.DIRECTORY).listFiles().isNullOrEmpty())
	}

	@Test
	fun systemApprovedProjectionRecordsPausesFinalizesAndStagesPrivateVideo() {
		ActivityScenario.launch<ScreenProjectionRequestActivity>(Intent(context, ScreenProjectionRequestActivity::class.java)).use {
			approveSystemProjection()
			waitFor(15_000) { recorder.state.value is ScreenRecordingState.Recording }
		}
		context.startForegroundService(
			Intent(context, ScreenRecordingService::class.java)
				.setAction(ScreenRecordingService.ACTION_START)
				.putExtra(ScreenRecordingService.EXTRA_RESULT_CODE, Activity.RESULT_CANCELED),
		)
		Thread.sleep(200)
		assertTrue(recorder.state.value is ScreenRecordingState.Recording)
		Thread.sleep(900)
		recorder.pause()
		waitFor { (recorder.state.value as? ScreenRecordingState.Recording)?.paused == true }
		val pausedAt = (recorder.state.value as ScreenRecordingState.Recording).elapsedMs
		Thread.sleep(300)
		assertTrue((recorder.state.value as ScreenRecordingState.Recording).elapsedMs - pausedAt < 150)
		recorder.resume()
		waitFor { (recorder.state.value as? ScreenRecordingState.Recording)?.paused == false }
		Thread.sleep(900)
		recorder.finish()
		waitFor(15_000) { recorder.state.value is ScreenRecordingState.Ready }

		val recording = (recorder.state.value as ScreenRecordingState.Ready).recording
		assertTrue(recording.durationMs >= ScreenRecordingStore.MIN_DURATION_MS)
		assertTrue(recording.file.isFile && recording.sizeBytes > 0)
		assertTrue(recording.width > 0 && recording.height > 0)
		val uri = recorder.contentUri(recording)
		assertEquals("content", uri.scheme)
		assertEquals("video/mp4", context.contentResolver.getType(uri))
		val metadata = MediaMetadataRetriever()
		try {
			metadata.setDataSource(recording.file.absolutePath)
			assertNotNull(metadata.extractMetadata(MediaMetadataRetriever.METADATA_KEY_DURATION))
			assertTrue(metadata.extractMetadata(MediaMetadataRetriever.METADATA_KEY_VIDEO_WIDTH)!!.toInt() > 0)
			assertTrue(metadata.extractMetadata(MediaMetadataRetriever.METADATA_KEY_VIDEO_HEIGHT)!!.toInt() > 0)
		} finally {
			metadata.release()
		}
		val pending = runBlocking { AndroidChatAttachmentUiActions(context).stageScreenRecording(uri) }
		assertEquals("android_screen_recording", pending.chatContextSource)
		assertEquals("video/mp4", pending.mimeType)
		assertTrue(!pending.transcribeAudio)
		runBlocking { AndroidChatAttachmentUiActions(context).discardUpload(pending.uploadId) }
		assertNotNull(context.getSystemService(NotificationManager::class.java).getNotificationChannel("clara_screen_recording"))
	}

	@Test
	fun rejectedReadyDiscardStaysVisibleAndCanBeRetried() {
		val store = ScreenRecordingStore(context)
		val target = store.prepare(720, 1_280)
		target.partialFile.writeBytes(ByteArray(4_096))
		val recording = store.finish(target, 1_000)
		ScreenRecordingService.resetState()
		recorder.restore()
		waitFor { recorder.state.value is ScreenRecordingState.Ready }

		AndroidScreenRecorder(context) { false }.discard()

		val failed = recorder.state.value as ScreenRecordingState.Failed
		assertEquals(recording.id, failed.retainedId)
		assertTrue(recording.file.exists())
		AndroidScreenRecorder(context, store::discard).discard()
		waitFor { recorder.state.value is ScreenRecordingState.Idle }
		assertTrue(!recording.file.exists())
	}

	private fun approveSystemProjection() {
		assertTrue(
			"Android did not show its screen-sharing consent UI",
			device.wait(Until.hasObject(By.textContains("Share")), 8_000) || device.wait(Until.hasObject(By.textContains("Start")), 2_000),
		)
		device.findObjects(By.pkg("com.android.systemui")).firstOrNull { it.text?.contains("entire screen", ignoreCase = true) == true }?.let {
			it.click()
			return
		}
		device.findObject(By.text("Share one app"))?.click()
		if (device.wait(Until.hasObject(By.textContains("entire screen")), 1_500)) {
			device.findObjects(By.pkg("com.android.systemui")).firstOrNull { it.text?.contains("entire screen", ignoreCase = true) == true }?.click()
		}
		val approve =
			listOf("Next", "Share screen", "Start now", "Start recording", "Continue")
				.asSequence()
				.mapNotNull { label -> device.findObject(By.text(label)) }
				.firstOrNull()
				?: error("No approval action in Android screen-sharing UI: ${device.findObjects(By.pkg("com.android.systemui")).mapNotNull { it.text }}")
		approve.click()
	}

	private fun grant(permission: String) {
		if (context.checkSelfPermission(permission) == PackageManager.PERMISSION_GRANTED) return
		instrumentation.uiAutomation.executeShellCommand("pm grant ${context.packageName} $permission").close()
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
