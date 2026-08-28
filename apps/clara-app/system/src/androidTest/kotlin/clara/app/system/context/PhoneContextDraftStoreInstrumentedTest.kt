package clara.app.system.context

import android.content.Context
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import clara.app.system.security.SensitiveDraftStore
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import java.io.File
import java.nio.charset.StandardCharsets

@RunWith(AndroidJUnit4::class)
class PhoneContextDraftStoreInstrumentedTest {
	private lateinit var context: Context

	@Before
	fun reset() {
		context = ApplicationProvider.getApplicationContext()
		SensitiveDraftStore.clear(context)
	}

	@After
	fun clean() {
		SensitiveDraftStore.clear(context)
	}

	@Test
	fun encryptsReopensAndExplicitlyClearsTheCompleteDraft() {
		val draft =
			PhoneContextConfiguration(
				locationMode = PhoneLocationMode.BACKGROUND,
				precision = PhoneLocationPrecision.PRECISE,
				activityEnabled = true,
				deviceStateEnabled = true,
				bluetoothEnabled = true,
				approvedBluetoothDevices = listOf(ApprovedBluetoothDevice("b".repeat(64), "Private car")),
				retentionDays = 90,
				sampleIntervalMinutes = 60,
			)
		val store = PhoneContextDraftStore(context)

		assertTrue(store.saveConfiguration(draft))
		val encodedFiles = File(context.filesDir, SensitiveDraftStore.DIRECTORY).listFiles().orEmpty()
		assertEquals(1, encodedFiles.size)
		assertFalse(String(encodedFiles.single().readBytes(), StandardCharsets.UTF_8).contains("Private car"))
		assertEquals(draft, PhoneContextDraftStore(context).loadConfiguration().getOrThrow())
		assertTrue(store.clearConfiguration())
		assertNull(store.loadConfiguration().getOrThrow())
	}
}
