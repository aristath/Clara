package clara.app.system.automation

import clara.app.system.context.PhoneActivity
import clara.app.system.context.PhoneActivityTransition
import clara.app.system.context.PhoneGeofenceTransition
import clara.app.system.context.PhoneHeadsetState
import clara.app.system.context.PhoneNetworkType
import clara.app.system.context.activityObservation
import clara.app.system.context.deviceStateObservation
import clara.app.system.context.geofenceObservation
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Test

class PhoneAutomationEventFactoryTest {
	@Test
	fun `notification lifecycle becomes a filterable immutable event`() {
		val source = buildJsonObject {
			put("id", SOURCE_ID)
			put("lifecycle", "ranking")
			put("packageName", "org.example.chat")
			put("channelId", "messages")
			put("category", "msg")
			put("text", "hello")
		}
		val event = PhoneAutomationEventFactory.notification(source, "ranking", postedAt = 900, observedAt = 1_000, retentionDays = 30)

		assertEquals(PhoneAutomationEventKind.NOTIFICATION, event.kind)
		assertEquals("updated", event.payload["event"]?.jsonPrimitive?.content)
		assertEquals("org.example.chat", event.payload["packageName"]?.jsonPrimitive?.content)
		assertEquals(1_000, event.occurredAt)
		assertEquals(event.id, PhoneAutomationEventFactory.notification(source, "ranking", 900, 1_000, 30).id)
	}

	@Test
	fun `geofence and activity transitions preserve their rule fields`() {
		val location = PhoneAutomationEventFactory.context(
			geofenceObservation(SOURCE_ID, 2_000, PLACE_ID, PhoneGeofenceTransition.ENTER),
			retentionDays = 14,
		)
		assertEquals(PhoneAutomationEventKind.LOCATION, location?.kind)
		assertEquals("enter", location?.payload?.get("transition")?.jsonPrimitive?.content)
		assertEquals(PLACE_ID, location?.payload?.get("placeId")?.jsonPrimitive?.content)

		val activity = PhoneAutomationEventFactory.context(
			activityObservation(SOURCE_ID, 2_100, PhoneActivity.CYCLING, null, PhoneActivityTransition.ENTER),
			retentionDays = 14,
		)
		assertEquals(PhoneAutomationEventKind.ACTIVITY, activity?.kind)
		assertEquals("cycling", activity?.payload?.get("activity")?.jsonPrimitive?.content)
		assertNull(
			PhoneAutomationEventFactory.context(
				activityObservation(SOURCE_ID, 2_200, PhoneActivity.WALKING, 80, PhoneActivityTransition.SAMPLE),
				retentionDays = 14,
			),
		)
	}

	@Test
	fun `device state yields separate charging and connectivity candidates`() {
		val source = deviceStateObservation(
			id = SOURCE_ID,
			observedAt = 3_000,
			batteryPercent = 42,
			charging = true,
			powerSave = false,
			networkType = PhoneNetworkType.WIFI,
			metered = false,
			validated = true,
			headset = PhoneHeadsetState.NONE,
			bluetooth = emptyList(),
		)
		val candidates = PhoneAutomationEventFactory.deviceState(source, retentionDays = 30)

		assertEquals("connected", candidates.charging.payload["state"]?.jsonPrimitive?.content)
		assertEquals(42, candidates.charging.payload["batteryPercent"]?.jsonPrimitive?.content?.toInt())
		assertEquals("online", candidates.connectivity.payload["state"]?.jsonPrimitive?.content)
		assertEquals("wifi", candidates.connectivity.payload["networkType"]?.jsonPrimitive?.content)
		assertEquals(2, setOf(candidates.charging.id, candidates.connectivity.id).size)
	}

	@Test
	fun `health events retain type identity and approved record context`() {
		val record = buildJsonObject {
			put("recordId", "provider-record")
			put("recordType", "steps")
			put("lastModifiedAt", 4_000)
			put("values", buildJsonObject { put("count", 1234) })
		}
		val event = PhoneAutomationEventFactory.health(BATCH_ID, record, "updated", observedAt = 4_100, retentionDays = 365)

		assertEquals("updated", event.payload["event"]?.jsonPrimitive?.content)
		assertEquals("steps", event.payload["recordType"]?.jsonPrimitive?.content)
		assertEquals(1234, event.payload["record"]?.jsonObject?.get("values")?.jsonObject?.get("count")?.jsonPrimitive?.content?.toInt())
	}

	@Test
	fun `large health series retain provenance without exceeding the event envelope`() {
		val record = buildJsonObject {
			put("recordId", "provider-record")
			put("recordType", "heart_rate")
			put("dataOriginPackage", "org.example.watch")
			put("lastModifiedAt", 4_000)
			put("values", buildJsonObject { put("samples", "x".repeat(PhoneAutomationEvent.MAX_EVENT_BYTES)) })
		}
		val event = PhoneAutomationEventFactory.health(BATCH_ID, record, "created", observedAt = 4_100, retentionDays = 365)
		val retained = event.payload["record"]!!.jsonObject

		assertEquals("org.example.watch", retained["dataOriginPackage"]?.jsonPrimitive?.content)
		assertEquals("true", retained["contentTruncated"]?.jsonPrimitive?.content)
		assertNull(retained["values"])
	}

	private companion object {
		const val SOURCE_ID = "71000000-0000-4000-8000-000000000001"
		const val PLACE_ID = "72000000-0000-4000-8000-000000000001"
		const val BATCH_ID = "73000000-0000-4000-8000-000000000001"
	}
}
