package clara.app.system.context

import android.content.Context
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import clara.app.system.security.SensitivePayloadCodec
import clara.app.system.service.ClaraBackgroundSync
import clara.app.system.sync.MirrorDb
import clara.app.system.sync.payloadObject
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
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
		val access = PhoneContextAccess(context, { grants }, {})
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
		MirrorDb(context).use { assertEquals(1, it.phoneContextObservations("location").size) }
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
		MirrorDb(context).use { assertEquals(1, it.phoneContextObservations("location").size) }
		assertEquals(PhoneContextChangeResult.QUEUED, access.deleteData("location"))
		MirrorDb(context).use { assertTrue(it.phoneContextObservations("location").isEmpty()) }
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

	@Test
	fun fusedLocationSeamHonorsApproximateAuthorityBeforeQueueing() = runBlocking {
		val access = PhoneContextAccess(context, { grants }, {})
		assertEquals(
			PhoneContextChangeResult.QUEUED,
			access.configure(
				PhoneContextConfiguration(
					locationMode = PhoneLocationMode.ON_DEMAND,
					precision = PhoneLocationPrecision.APPROXIMATE,
				),
			),
		)
		var requested: PhoneLocationPrecision? = null
		val collector =
			PhoneLocationCollector(
				context,
				access,
				CurrentLocationSource { precision ->
					requested = precision
					CollectedLocation(
						PhoneLocationReading(37.98381, 23.727539, 4.0, "fake-fused", false, altitudeMeters = 100.0),
						observedAt = 1_000,
					)
				},
			)
		val deterministicId = "01234567-89ab-4def-8abc-0123456789ab"
		assertEquals(
			deterministicId,
			collector.collectCurrent(
				"current_request",
				PhoneLocationPrecision.PRECISE,
				observationId = deterministicId,
			)?.id,
		)
		assertEquals(PhoneLocationPrecision.APPROXIMATE, requested)
		MirrorDb(context).use { db ->
			val write = db.pendingOutbox(now = Long.MAX_VALUE).single { it.op == "phone.context.observe" }.payloadObject()
			val data = write["observations"]!!.jsonArray.single().jsonObject["data"]!!.jsonObject
			assertEquals("37.98", data["latitude"]?.jsonPrimitive?.content)
			assertEquals("23.73", data["longitude"]?.jsonPrimitive?.content)
			assertFalse("altitudeMeters" in data)
		}
	}

	@Test
	fun fusedLocationSeamCancelsAProviderThatNeverCompletes() = runBlocking {
		val access = PhoneContextAccess(context, { grants }, {})
		assertEquals(
			PhoneContextChangeResult.QUEUED,
			access.configure(
				PhoneContextConfiguration(
					locationMode = PhoneLocationMode.ON_DEMAND,
					precision = PhoneLocationPrecision.PRECISE,
				),
			),
		)
		var cancelled = false
		val collector =
			PhoneLocationCollector(
				context,
				access,
				CurrentLocationSource {
					suspendCancellableCoroutine { continuation ->
						continuation.invokeOnCancellation { cancelled = true }
					}
				},
				sourceTimeoutMs = 25,
			)

		assertNull(collector.collectCurrent("current_request", PhoneLocationPrecision.PRECISE))
		assertTrue(cancelled)
		assertEquals("Android location request timed out", access.state().error)
		MirrorDb(context).use { db ->
			assertTrue(db.pendingOutbox(now = Long.MAX_VALUE).none { it.op == "phone.context.observe" })
		}
	}

	@Test
	fun geofenceEventsRequireExplicitPreciseBackgroundAuthority() {
		val access = PhoneContextAccess(context, { grants }, {})
		assertEquals(
			PhoneContextChangeResult.QUEUED,
			access.configure(
				PhoneContextConfiguration(
					locationMode = PhoneLocationMode.BACKGROUND,
					precision = PhoneLocationPrecision.APPROXIMATE,
				),
			),
		)
		val approximateEvent =
			geofenceObservation(
				"11234567-89ab-4def-8abc-0123456789ab",
				1_000,
				"21234567-89ab-4def-8abc-0123456789ab",
				PhoneGeofenceTransition.ENTER,
			)
		assertFalse(access.queueObservation(approximateEvent))

		assertEquals(
			PhoneContextChangeResult.QUEUED,
			access.configure(
				PhoneContextConfiguration(
					locationMode = PhoneLocationMode.BACKGROUND,
					precision = PhoneLocationPrecision.PRECISE,
				),
			),
		)
		val preciseEvent =
			geofenceObservation(
				"31234567-89ab-4def-8abc-0123456789ab",
				1_001,
				"21234567-89ab-4def-8abc-0123456789ab",
				PhoneGeofenceTransition.EXIT,
			)
		assertTrue(access.queueObservation(preciseEvent))
		MirrorDb(context).use { db ->
			assertEquals(MirrorDb.AutomationEventQueueStats(queued = 1), db.automationEventQueueStats())
			assertEquals(1, db.flushAutomationEventBatches(now = 1_002))
			val event = db.outboxForOperations(setOf("automation.event.batch")).single().payloadObject()["events"]!!.jsonArray.single().jsonObject
			assertEquals("location", event["kind"]?.jsonPrimitive?.content)
			assertEquals("exit", event["payload"]?.jsonObject?.get("transition")?.jsonPrimitive?.content)
		}
	}

	@Test
	fun deviceSamplesBaselineThenEmitOnlyChargingAndConnectivityTransitions() {
		val access = PhoneContextAccess(context, { grants }, {})
		assertEquals(
			PhoneContextChangeResult.QUEUED,
			access.configure(PhoneContextConfiguration(deviceStateEnabled = true, retentionDays = 30)),
		)
		fun observation(id: String, at: Long, charging: Boolean, network: PhoneNetworkType) =
			deviceStateObservation(
				id = id,
				observedAt = at,
				batteryPercent = 42,
				charging = charging,
				powerSave = false,
				networkType = network,
				metered = false,
				validated = network != PhoneNetworkType.NONE,
				headset = PhoneHeadsetState.NONE,
				bluetooth = emptyList(),
			)

		assertTrue(access.queueObservation(observation("51000000-0000-4000-8000-000000000001", 10_000, false, PhoneNetworkType.NONE)))
		assertTrue(access.queueObservation(observation("51000000-0000-4000-8000-000000000002", 10_001, false, PhoneNetworkType.NONE)))
		MirrorDb(context).use { assertEquals(MirrorDb.AutomationEventQueueStats(), it.automationEventQueueStats()) }
		assertTrue(access.queueObservation(observation("51000000-0000-4000-8000-000000000003", 10_002, true, PhoneNetworkType.NONE)))
		assertTrue(access.queueObservation(observation("51000000-0000-4000-8000-000000000004", 10_003, true, PhoneNetworkType.WIFI)))
		MirrorDb(context).use { db ->
			assertEquals(MirrorDb.AutomationEventQueueStats(queued = 2), db.automationEventQueueStats())
			assertEquals(1, db.flushAutomationEventBatches(now = 10_004))
			val events = db.outboxForOperations(setOf("automation.event.batch")).single().payloadObject()["events"]!!.jsonArray
			assertEquals(listOf("charging", "connectivity"), events.map { it.jsonObject["kind"]!!.jsonPrimitive.content })
			assertEquals("connected", events[0].jsonObject["payload"]!!.jsonObject["state"]?.jsonPrimitive?.content)
			assertEquals("online", events[1].jsonObject["payload"]!!.jsonObject["state"]?.jsonPrimitive?.content)
		}
	}

	@Test
	fun namedPlaceMutationsRemainVisibleEncryptedAndReplaceableWhileOffline() {
		val access = PhoneContextAccess(context, { grants }, {})
		assertEquals(
			PhoneContextChangeResult.QUEUED,
			access.configure(
				PhoneContextConfiguration(
					locationMode = PhoneLocationMode.BACKGROUND,
					precision = PhoneLocationPrecision.PRECISE,
				),
			),
		)
		val placeId = "41234567-89ab-4def-8abc-0123456789ab"
		assertEquals(
			PhoneContextChangeResult.QUEUED,
			access.savePlace(PhonePlace(placeId, "Home", 37.98, 23.72, 150.0, true)),
		)
		assertEquals("Home", access.state().places.single().name)

		MirrorDb(context).use { db ->
			val sealed =
				db.readableDatabase.query("phone_context_place_pending", arrayOf("payload"), null, null, null, null, null).use {
					assertTrue(it.moveToFirst())
					it.getString(0)
				}
			assertTrue(SensitivePayloadCodec.isEncoded(sealed))
			assertFalse(sealed.contains("Home"))
		}

		assertEquals(
			PhoneContextChangeResult.QUEUED,
			access.savePlace(PhonePlace(placeId, "Home", 37.98, 23.72, 250.0, true)),
		)
		assertEquals(250.0, access.state().places.single().radiusMeters, 0.0)
		MirrorDb(context).use { db ->
			assertEquals(1, db.pendingOutbox(now = Long.MAX_VALUE).count { it.op == "phone.context.place.upsert" })
		}

		assertEquals(PhoneContextChangeResult.QUEUED, access.removePlace(placeId))
		assertTrue(access.state().places.isEmpty())
		MirrorDb(context).use { db ->
			val placeChanges = db.pendingOutbox(now = Long.MAX_VALUE).filter { it.op.startsWith("phone.context.place.") }
			assertEquals(listOf("phone.context.place.remove"), placeChanges.map(MirrorDb.OutboxItem::op))
		}
	}

	private companion object {
		const val PREFERENCES = "clara_phone_context_v1"
	}
}
