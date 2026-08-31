package clara.app.ui

import android.Manifest
import android.content.Intent
import android.net.Uri
import android.util.Base64
import androidx.compose.ui.test.junit4.createEmptyComposeRule
import androidx.test.core.app.ActivityScenario
import androidx.test.core.app.ApplicationProvider
import androidx.test.platform.app.InstrumentationRegistry
import clara.app.system.context.PhoneContextAccess
import clara.app.system.context.PhoneContextChangeResult
import clara.app.system.context.PhoneContextConfiguration
import clara.app.system.context.PhoneLocationMode
import clara.app.system.context.PhoneLocationPrecision
import clara.app.system.service.ClaraBackgroundSync
import clara.app.system.service.DataSyncService
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.double
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Assume.assumeTrue
import org.junit.Rule
import org.junit.Test

/** Production phone-context acceptance; scripts/test-live-phone-context.sh owns the fixture and Core audit. */
class LivePhoneContextInstrumentedTest {
	@get:Rule
	val compose = createEmptyComposeRule()

	private val context
		get() = ApplicationProvider.getApplicationContext<android.content.Context>()
	private val instrumentation
		get() = InstrumentationRegistry.getInstrumentation()

	@Test
	fun collectsApproximateAndPreciseCurrentLocationThroughTor() {
		val arguments = InstrumentationRegistry.getArguments()
		val encoded = arguments.getString(ARG_PAIRING_PAYLOAD)
		assumeTrue("Run through scripts/test-live-phone-context.sh", !encoded.isNullOrBlank())
		val payload = String(Base64.decode(requireNotNull(encoded), Base64.DEFAULT), Charsets.UTF_8)
		val expectedRoute = arguments.getString(ARG_CONNECTION_ROUTE) ?: "CLOUDFLARE"
		instrumentation.uiAutomation.grantRuntimePermission(context.packageName, Manifest.permission.ACCESS_COARSE_LOCATION)
		instrumentation.uiAutomation.grantRuntimePermission(context.packageName, Manifest.permission.ACCESS_FINE_LOCATION)

		val intent = Intent(Intent.ACTION_VIEW, Uri.parse(payload), context, MainActivity::class.java)
		try {
			ActivityScenario.launch<MainActivity>(intent).use {
				compose.waitUntil(timeoutMillis = PAIRING_TIMEOUT_MS) {
					val state = DataSyncService.connectionState.value
					state.connected && state.route == expectedRoute
				}
				val access = PhoneContextAccess(context)
				assertEquals(
					PhoneContextChangeResult.QUEUED,
					access.configure(
						PhoneContextConfiguration(
							locationMode = PhoneLocationMode.ON_DEMAND,
							precision = PhoneLocationPrecision.PRECISE,
							retentionDays = 7,
						),
					),
				)
				awaitContextWrites()
				val precise = awaitLocation("precise", minimumCount = 1)
				assertTrue(precise.data().double("accuracyMeters") < 1_000.0)
				assertTrue(
					precise.data().double("latitude") != roundedCoordinate(precise.data().double("latitude")) ||
						precise.data().double("longitude") != roundedCoordinate(precise.data().double("longitude")),
				)

				assertEquals(
					PhoneContextChangeResult.QUEUED,
					access.configure(
						PhoneContextConfiguration(
							locationMode = PhoneLocationMode.ON_DEMAND,
							precision = PhoneLocationPrecision.APPROXIMATE,
							retentionDays = 7,
						),
					),
				)
				awaitContextWrites()
				val approximate = awaitLocation("approximate", minimumCount = 2)
				assertTrue(approximate.data().double("accuracyMeters") >= 1_000.0)
				assertEquals(roundedCoordinate(approximate.data().double("latitude")), approximate.data().double("latitude"), 0.0)
				assertEquals(roundedCoordinate(approximate.data().double("longitude")), approximate.data().double("longitude"), 0.0)
				assertFalse(approximate.data().containsKey("altitudeMeters"))
				assertFalse(approximate.data().containsKey("speedMetersPerSecond"))
				assertFalse(approximate.data().containsKey("bearingDegrees"))
			}
		} finally {
			DataSyncService.setKeepLiveInBackground(context, false)
			DataSyncService.stopLive(context)
			compose.waitUntil(timeoutMillis = 5_000) { DataSyncService.INSTANCE == null }
			ClaraBackgroundSync.cancel(context)
		}
	}

	private fun awaitContextWrites() {
		compose.waitUntil(timeoutMillis = WRITE_TIMEOUT_MS) {
			val service = DataSyncService.INSTANCE ?: return@waitUntil false
			service.db.pendingOutbox(limit = 200, now = Long.MAX_VALUE).none { it.op.startsWith("phone.context.") } &&
				service.db.failedOutbox().none { it.op.startsWith("phone.context.") }
		}
	}

	private fun awaitLocation(
		precision: String,
		minimumCount: Int,
	): JsonObject {
		var result: JsonObject? = null
		compose.waitUntil(timeoutMillis = LOCATION_TIMEOUT_MS) {
			val service = DataSyncService.INSTANCE ?: return@waitUntil false
			PhoneContextAccess(context).state().error?.let { error("Location collection failed: $it") }
			val observations = service.db.phoneContextObservations("location")
			if (observations.size < minimumCount) return@waitUntil false
			result =
				observations
					.map { Json.parseToJsonElement(it.payload).jsonObject }
					.firstOrNull { it.data().string("precision") == precision }
			result != null
		}
		awaitContextWrites()
		return checkNotNull(result)
	}

	private fun JsonObject.data(): JsonObject = getValue("data").jsonObject

	private fun JsonObject.string(key: String): String = getValue(key).jsonPrimitive.content

	private fun JsonObject.double(key: String): Double = getValue(key).jsonPrimitive.double

	private fun roundedCoordinate(value: Double): Double = kotlin.math.round(value * 100.0) / 100.0

	private companion object {
		const val ARG_PAIRING_PAYLOAD = "pairingPayloadBase64"
		const val ARG_CONNECTION_ROUTE = "expectedConnectionRoute"
		const val PAIRING_TIMEOUT_MS = 4 * 60_000L
		const val WRITE_TIMEOUT_MS = 90_000L
		const val LOCATION_TIMEOUT_MS = 180_000L
	}
}
