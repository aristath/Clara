package clara.app.system.service

import android.content.Context
import android.util.Base64
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.work.WorkInfo
import androidx.work.WorkManager
import clara.app.system.pipe.BoxEndpoint
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import java.util.concurrent.TimeUnit

@RunWith(AndroidJUnit4::class)
class ClaraBackgroundSyncInstrumentedTest {
	private val context
		get() = ApplicationProvider.getApplicationContext<Context>()

	@After
	fun erasePairingAndWork() {
		DataSyncService.unpair(context)
	}

	@Test
	fun pairedPhoneRegistersUniquePeriodicAndExitCatchUpWork() {
		DataSyncService.unpair(context)
		DataSyncService.savePairing(
			context = context,
			boxPubkeyB64 = Base64.encodeToString(ByteArray(32) { it.toByte() }, Base64.NO_WRAP),
			user = "scheduler-test",
			endpoint = testEndpoint(),
		)

		ClaraBackgroundSync.schedule(context)
		ClaraBackgroundSync.enqueueCatchUp(context)

		val manager = WorkManager.getInstance(context)
		val periodic = manager.getWorkInfosForUniqueWork(ClaraBackgroundSync.PERIODIC_WORK).get(10, TimeUnit.SECONDS)
		val oneTime = manager.getWorkInfosForUniqueWork(ClaraBackgroundSync.ONE_TIME_WORK).get(10, TimeUnit.SECONDS)
		assertEquals(1, periodic.size)
		assertEquals(1, oneTime.size)
		assertTrue(periodic.single().state == WorkInfo.State.ENQUEUED || periodic.single().state == WorkInfo.State.RUNNING)
		assertTrue(oneTime.single().state == WorkInfo.State.ENQUEUED || oneTime.single().state == WorkInfo.State.RUNNING)
	}

	private fun testEndpoint(): BoxEndpoint =
		BoxEndpoint("wss://clara.example.invalid/api/pipe/ws", "user-1", "token_12345678901234567890")
}
