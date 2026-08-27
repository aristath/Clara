package clara.app.system.context

import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertNotEquals
import kotlin.test.assertTrue

class PhoneContextModelsTest {
	@Test
	fun `non-persisting location preview applies the selected precision`() = runBlocking {
		val source =
			CurrentLocationSource {
				CollectedLocation(
					PhoneLocationReading(37.98381, 23.727539, 4.0, "fake", false),
					observedAt = 1_000,
				)
			}
		val approximate = PhoneContextPreview(source).currentLocation(PhoneLocationPrecision.APPROXIMATE)
		val precise = PhoneContextPreview(source).currentLocation(PhoneLocationPrecision.PRECISE)

		assertEquals(37.98, approximate?.latitude)
		assertEquals(23.73, approximate?.longitude)
		assertEquals(1_000.0, approximate?.accuracyMeters)
		assertEquals(37.98381, precise?.latitude)
		assertEquals(23.727539, precise?.longitude)
	}

	@Test
	fun `configuration serializes the complete explicit authority`() {
		val device = ApprovedBluetoothDevice("a".repeat(64), "Car audio")
		val payload =
			PhoneContextConfiguration(
				locationMode = PhoneLocationMode.BACKGROUND,
				precision = PhoneLocationPrecision.PRECISE,
				activityEnabled = true,
				deviceStateEnabled = true,
				bluetoothEnabled = true,
				approvedBluetoothDevices = listOf(device),
				retentionDays = 90,
				sampleIntervalMinutes = 60,
			).toPayload()

		assertEquals("background", payload["locationMode"]?.jsonPrimitive?.content)
		assertEquals("precise", payload["precision"]?.jsonPrimitive?.content)
		assertTrue(payload["activityEnabled"]?.jsonPrimitive?.content?.toBoolean() == true)
		assertEquals("Car audio", payload["approvedBluetoothDevices"]?.jsonArray?.single()?.jsonObject?.get("name")?.jsonPrimitive?.content)
		assertFalse(payload.toString().contains("00:11:22:33:44:55"))
		assertEquals(
			PhoneContextConfiguration(
				locationMode = PhoneLocationMode.BACKGROUND,
				precision = PhoneLocationPrecision.PRECISE,
				activityEnabled = true,
				deviceStateEnabled = true,
				bluetoothEnabled = true,
				approvedBluetoothDevices = listOf(device),
				retentionDays = 90,
				sampleIntervalMinutes = 60,
			),
			phoneContextConfiguration(payload),
		)
	}

	@Test
	fun `configuration refuses incoherent bluetooth duplicate and retention scopes`() {
		val device = ApprovedBluetoothDevice("a".repeat(64), "Car")
		assertFailsWith<IllegalArgumentException> {
			PhoneContextConfiguration(bluetoothEnabled = true)
		}
		assertFailsWith<IllegalArgumentException> {
			PhoneContextConfiguration(deviceStateEnabled = true, approvedBluetoothDevices = listOf(device))
		}
		assertFailsWith<IllegalArgumentException> {
			PhoneContextConfiguration(
				deviceStateEnabled = true,
				bluetoothEnabled = true,
				approvedBluetoothDevices = listOf(device, device),
			)
		}
		assertFailsWith<IllegalArgumentException> { PhoneContextConfiguration(retentionDays = 0) }
		assertFailsWith<IllegalArgumentException> { PhoneContextConfiguration(sampleIntervalMinutes = 5) }
	}

	@Test
	fun `approximate location is reduced before it enters durable storage`() {
		val observation =
			locationObservation(
				id = "01234567-89ab-4def-8abc-0123456789ab",
				observedAt = 100,
				reading =
					PhoneLocationReading(
						latitude = 37.983810,
						longitude = 23.727539,
						accuracyMeters = 4.5,
						provider = "fused",
						isMock = false,
						altitudeMeters = 117.0,
						speedMetersPerSecond = 2.0,
						bearingDegrees = 123.0,
					),
				precision = PhoneLocationPrecision.APPROXIMATE,
				captureReason = "current_request",
			).toPayload()
		val data = observation["data"]!!.jsonObject

		assertEquals("37.98", data["latitude"]?.jsonPrimitive?.content)
		assertEquals("23.73", data["longitude"]?.jsonPrimitive?.content)
		assertEquals("1000.0", data["accuracyMeters"]?.jsonPrimitive?.content)
		assertEquals("approximate_location", observation["sensitivity"]?.jsonPrimitive?.content)
		assertFalse("altitudeMeters" in data)
		assertFalse("speedMetersPerSecond" in data)
		assertFalse("bearingDegrees" in data)
	}

	@Test
	fun `precise location preserves supported sensor values and provenance`() {
		val observation =
			locationObservation(
				id = "01234567-89ab-4def-8abc-0123456789ab",
				observedAt = 100,
				reading = PhoneLocationReading(37.9, 23.7, 3.0, "fused", false, 90.0, 1.0, 45.0),
				precision = PhoneLocationPrecision.PRECISE,
				captureReason = "background_sample",
			).toPayload()

		assertEquals("android", observation["source"]?.jsonPrimitive?.content)
		assertEquals("fused_location", observation["provenance"]?.jsonPrimitive?.content)
		assertEquals("precise_location", observation["sensitivity"]?.jsonPrimitive?.content)
		assertEquals("90.0", observation["data"]?.jsonObject?.get("altitudeMeters")?.jsonPrimitive?.content)
	}

	@Test
	fun `activity geofence and device state match the bounded Core schema`() {
		val activity =
			activityObservation(
				"01234567-89ab-4def-8abc-0123456789ab",
				100,
				PhoneActivity.CYCLING,
				null,
				PhoneActivityTransition.ENTER,
			).toPayload()
		val sample =
			activityObservation(
				"41234567-89ab-4def-8abc-0123456789ab",
				103,
				PhoneActivity.WALKING,
				87,
				PhoneActivityTransition.SAMPLE,
			).toPayload()
		val geofence =
			geofenceObservation(
				"11234567-89ab-4def-8abc-0123456789ab",
				101,
				"21234567-89ab-4def-8abc-0123456789ab",
				PhoneGeofenceTransition.DWELL,
			).toPayload()
		val device =
			deviceStateObservation(
				"31234567-89ab-4def-8abc-0123456789ab",
				102,
				null,
				charging = false,
				powerSave = true,
				networkType = PhoneNetworkType.VPN,
				metered = false,
				validated = true,
				headset = PhoneHeadsetState.BLUETOOTH,
				bluetooth = listOf(BluetoothDeviceState("b".repeat(64), "Headphones", true)),
			).toPayload()

		assertEquals("cycling", activity["data"]?.jsonObject?.get("activity")?.jsonPrimitive?.content)
		assertFalse("confidence" in activity["data"]!!.jsonObject)
		assertEquals("87", sample["data"]?.jsonObject?.get("confidence")?.jsonPrimitive?.content)
		assertEquals("dwell", geofence["data"]?.jsonObject?.get("transition")?.jsonPrimitive?.content)
		assertTrue(device["data"]?.jsonObject?.get("batteryPercent") == JsonNull)
		assertEquals("vpn", device["data"]?.jsonObject?.get("network")?.jsonObject?.get("type")?.jsonPrimitive?.content)
	}

	@Test
	fun `bluetooth identities are salted stable and never contain the raw address`() {
		val raw = "00:11:22:33:44:55"
		val first = bluetoothDeviceId(ByteArray(32) { 7 }, raw)
		val repeated = bluetoothDeviceId(ByteArray(32) { 7 }, raw.lowercase())
		val otherInstall = bluetoothDeviceId(ByteArray(32) { 9 }, raw)

		assertEquals(first, repeated)
		assertNotEquals(first, otherInstall)
		assertEquals(64, first.length)
		assertFalse(first.contains(raw))
	}

	@Test
	fun `effective authority safely follows independent Android grants`() {
		val approved = ApprovedBluetoothDevice("c".repeat(64), "Watch")
		val desired =
			PhoneContextConfiguration(
				locationMode = PhoneLocationMode.BACKGROUND,
				precision = PhoneLocationPrecision.PRECISE,
				activityEnabled = true,
				deviceStateEnabled = true,
				bluetoothEnabled = true,
				approvedBluetoothDevices = listOf(approved),
			)
		val reduced =
			effectivePhoneContextConfiguration(
				desired,
				PhoneContextPermissions(
					coarseLocation = true,
					preciseLocation = false,
					backgroundLocation = false,
					activityRecognition = false,
					bluetoothConnect = false,
				),
			)

		assertEquals(PhoneLocationMode.ON_DEMAND, reduced.locationMode)
		assertEquals(PhoneLocationPrecision.APPROXIMATE, reduced.precision)
		assertFalse(reduced.activityEnabled)
		assertTrue(reduced.deviceStateEnabled)
		assertFalse(reduced.bluetoothEnabled)
		assertTrue(reduced.approvedBluetoothDevices.isEmpty())
		assertEquals(
			listOf("Precise location is unavailable", "Background location is off", "Activity recognition is off", "Nearby-device access is off"),
			pausedPhoneContextReasons(
				desired,
				PhoneContextPermissions(true, false, false, false, false),
			),
		)
	}

	@Test
	fun `platform activity geofence and headset values map to the bounded wire vocabulary`() {
		assertEquals(PhoneActivity.DRIVING, phoneActivity(com.google.android.gms.location.DetectedActivity.IN_VEHICLE))
		assertEquals(PhoneActivity.CYCLING, phoneActivity(com.google.android.gms.location.DetectedActivity.ON_BICYCLE))
		assertEquals(PhoneActivity.WALKING, phoneActivity(com.google.android.gms.location.DetectedActivity.ON_FOOT))
		assertEquals(PhoneActivity.UNKNOWN, phoneActivity(com.google.android.gms.location.DetectedActivity.TILTING))
		assertEquals(PhoneGeofenceTransition.ENTER, phoneGeofenceTransition(com.google.android.gms.location.Geofence.GEOFENCE_TRANSITION_ENTER))
		assertEquals(null, phoneGeofenceTransition(999))
		assertEquals(PhoneHeadsetState.NONE, phoneHeadsetState(emptySet()))
		assertEquals(
			PhoneHeadsetState.WIRED,
			phoneHeadsetState(setOf(android.media.AudioDeviceInfo.TYPE_WIRED_HEADPHONES)),
		)
		assertEquals(
			PhoneHeadsetState.MULTIPLE,
			phoneHeadsetState(
				setOf(android.media.AudioDeviceInfo.TYPE_BLE_HEADSET, android.media.AudioDeviceInfo.TYPE_USB_HEADSET),
			),
		)
	}
}
