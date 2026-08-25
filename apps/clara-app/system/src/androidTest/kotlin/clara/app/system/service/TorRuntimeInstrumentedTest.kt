package clara.app.system.service

import android.content.Context
import android.content.Intent
import android.os.SystemClock
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class TorRuntimeInstrumentedTest {
	private val context = ApplicationProvider.getApplicationContext<Context>()

	@Test
	fun dataSyncServiceRestartsReuseOneProcessTorRuntime() {
		TorRuntime.start(context)
		waitUntil { TorRuntime.serviceIdentityForTest() != null }
		val identity = TorRuntime.serviceIdentityForTest()
		val bindAttempts = TorRuntime.bindAttemptsForTest()
		assertNotNull(identity)

		repeat(2) {
			context.startForegroundService(Intent(context, DataSyncService::class.java))
			waitUntil { DataSyncService.INSTANCE != null }
			context.stopService(Intent(context, DataSyncService::class.java))
			waitUntil { DataSyncService.INSTANCE == null }
		}

		assertEquals(identity, TorRuntime.serviceIdentityForTest())
		assertEquals(bindAttempts, TorRuntime.bindAttemptsForTest())
	}

	private fun waitUntil(condition: () -> Boolean) {
		val deadline = SystemClock.elapsedRealtime() + 15_000
		while (!condition() && SystemClock.elapsedRealtime() < deadline) SystemClock.sleep(50)
		check(condition()) { "Timed out waiting for Android service state" }
	}
}
