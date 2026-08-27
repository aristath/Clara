package clara.app.ui.assistant

import android.Manifest
import android.content.Context
import android.speech.SpeechRecognizer
import androidx.test.core.app.ApplicationProvider
import androidx.test.platform.app.InstrumentationRegistry
import androidx.test.rule.GrantPermissionRule
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicReference

class AssistantSpeechPlatformInstrumentedTest {
	@get:Rule
	val microphonePermission: GrantPermissionRule = GrantPermissionRule.grant(Manifest.permission.RECORD_AUDIO)

	private val context = ApplicationProvider.getApplicationContext<Context>()
	private val instrumentation = InstrumentationRegistry.getInstrumentation()

	@Test
	fun realOnDeviceRecognizerCanStartAndReleaseCleanly() {
		assertTrue("The emulator has no on-device speech recognizer", SpeechRecognizer.isOnDeviceRecognitionAvailable(context))
		val controller = AssistantSpeechController(context)
		val started = AtomicReference<Result<Unit>>()
		instrumentation.runOnMainSync {
			started.set(controller.start("", {}, {}, {}))
			controller.cancel()
			controller.destroy()
		}
		assertTrue(started.get().exceptionOrNull()?.message, started.get().isSuccess)
	}

	@Test
	fun realOfflineVoiceInitializesAndCompletesAnUtterance() {
		val output = AssistantSpeechOutput(context)
		try {
			val prepared = awaitResult(20) { complete ->
				instrumentation.runOnMainSync { output.prepare(complete) }
			}
			assertTrue(prepared.exceptionOrNull()?.message, prepared.isSuccess)

			val spoken = awaitResult(30) { complete ->
				instrumentation.runOnMainSync { output.speak("Clara voice check.", complete) }
			}
			assertTrue(spoken.exceptionOrNull()?.message, spoken.isSuccess)
		} finally {
			instrumentation.runOnMainSync(output::destroy)
		}
	}

	private fun awaitResult(
		timeoutSeconds: Long,
		start: ((Result<Unit>) -> Unit) -> Unit,
	): Result<Unit> {
		val latch = CountDownLatch(1)
		val result = AtomicReference<Result<Unit>>()
		start { value ->
			result.set(value)
			latch.countDown()
		}
		assertTrue("Android speech callback timed out", latch.await(timeoutSeconds, TimeUnit.SECONDS))
		return result.get()
	}
}
