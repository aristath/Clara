package clara.app.system.context

import android.content.Context
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import clara.app.system.security.SensitivePayloadCodec
import clara.app.system.service.ClaraBackgroundSync
import clara.app.system.sync.MirrorDb
import clara.app.system.sync.payloadObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class PhoneContextAccessInstrumentedTest {
	private lateinit var context: Context
	private var grants = PhoneContextPermissions(true, true, true, true, true)

	@Before
	fun reset() {
		context = ApplicationProvider.getApplicationContext()
		ClaraBackgroundSync.cancel(context)
		context.deleteDatabase(MirrorDb.NAME)
		context.getSharedPreferences(PREFERENCES, Context.MODE_PRIVATE).edit().clear().commit()
		SensitivePayloadCodec.clear(context)
		grants = PhoneContextPermissions(true, true, true, true, true)
	}

	@After
	fun clean() {
		ClaraBackgroundSync.cancel(context)
		context.deleteDatabase(MirrorDb.NAME)
		context.getSharedPreferences(PREFERENCES, Context.MODE_PRIVATE).edit().clear().commit()
		SensitivePayloadCodec.clear(context)
	}

	@Test
	fun authorityIsEncryptedReducedOnRevocationAndRestoredWithoutDeletingHistory() {
		val access = PhoneContextAccess(context) { grants }
		val desired =
			PhoneContextConfiguration(
				locationMode = PhoneLocationMode.BACKGROUND,
				precision = PhoneLocationPrecision.PRECISE,
				activityEnabled = true,
				deviceStateEnabled = true,
				bluetoothEnabled = true,
				approvedBluetoothDevices = listOf(ApprovedBluetoothDevice("a".repeat(64), "Car")),
				retentionDays = 90,
				sampleIntervalMinutes = 60,
			)
		assertEquals(PhoneContextChangeResult.QUEUED, access.configure(desired))
		val location =
			locationObservation(
				"01234567-89ab-4def-8abc-0123456789ab",
				System.currentTimeMillis(),
				PhoneLocationReading(37.9838, 23.7275, 5.0, "fused", false),
				PhoneLocationPrecision.PRECISE,
				"background_sample",
			)
		assertTrue(access.queueObservation(location))

		val sealed = context.getSharedPreferences(PREFERENCES, Context.MODE_PRIVATE).getString("sealed_state", null).orEmpty()
		assertTrue(SensitivePayloadCodec.isEncoded(sealed))
		assertFalse(sealed.contains("background"))
		assertFalse(sealed.contains("Car"))

		grants = PhoneContextPermissions(true, false, false, false, false)
		assertEquals(PhoneContextChangeResult.QUEUED, access.reconcile())
		val reduced = access.state()
		assertEquals(PhoneLocationMode.ON_DEMAND, reduced.effective.locationMode)
		assertEquals(PhoneLocationPrecision.APPROXIMATE, reduced.effective.precision)
		assertFalse(reduced.effective.activityEnabled)
		assertFalse(reduced.effective.bluetoothEnabled)
		assertEquals(1, reduced.retainedObservations)
		assertEquals(4, reduced.pausedReasons.size)
		MirrorDb(context).use { db ->
			val configurations = db.pendingOutbox(now = Long.MAX_VALUE).filter { it.op == "phone.context.configure" }
			assertEquals(2, configurations.size)
			val latest = configurations.last().payloadObject()
			assertEquals("on_demand", latest["locationMode"]?.jsonPrimitive?.content)
			assertEquals("approximate", latest["precision"]?.jsonPrimitive?.content)
			assertFalse(latest["activityEnabled"]?.jsonPrimitive?.content?.toBoolean() == true)
		}

		assertEquals(PhoneContextChangeResult.QUEUED, access.disable())
		assertEquals(1, access.state().retainedObservations)
		assertEquals(PhoneContextChangeResult.QUEUED, access.deleteData("location"))
		assertEquals(0, access.state().retainedObservations)
	}

	@Test
	fun bluetoothIdentityIsStablePerInstallAndNotTheProviderAddress() {
		val access = PhoneContextAccess(context)
		val raw = "00:11:22:33:44:55"
		val first = access.bluetoothIdentity(raw)
		val repeated = access.bluetoothIdentity(raw.lowercase())

		assertEquals(first, repeated)
		assertEquals(64, first.length)
		assertFalse(first.contains(raw))
	}

	private companion object {
		const val PREFERENCES = "clara_phone_context_v1"
	}
}
