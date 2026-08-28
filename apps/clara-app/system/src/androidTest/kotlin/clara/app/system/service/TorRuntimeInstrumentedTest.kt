package clara.app.system.service

import android.content.Context
import android.content.Intent
import android.os.SystemClock
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import java.net.InetSocketAddress
import java.net.Socket

@RunWith(AndroidJUnit4::class)
class TorRuntimeInstrumentedTest {
	private companion object {
		// A first bootstrap has no cached consensus and can exceed two minutes on
		// the deliberately bandwidth-limited Android emulator network. Keep this
		// a bounded live-network proof while allowing the same cold start a newly
		// installed phone performs.
		const val COLD_BOOTSTRAP_TIMEOUT_MS = 4 * 60_000L
	}

	private val context = ApplicationProvider.getApplicationContext<Context>()

	@Test
	fun dataSyncServiceRestartsReuseOneProcessTorRuntime() = runBlocking {
		TorRuntime.start(context)
		waitUntil { TorRuntime.serviceIdentityForTest() != null }
		val identity = TorRuntime.serviceIdentityForTest()
		val bindAttempts = TorRuntime.bindAttemptsForTest()
		assertNotNull(identity)
		val socksPort = TorRuntime.awaitSocksPort(context, COLD_BOOTSTRAP_TIMEOUT_MS)
		assertTrue(
			"Tor runtime published a SOCKS listener that was not accepting connections",
			Socket().use { socket ->
				runCatching { socket.connect(InetSocketAddress("127.0.0.1", socksPort), 1_000) }.isSuccess
			},
		)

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
