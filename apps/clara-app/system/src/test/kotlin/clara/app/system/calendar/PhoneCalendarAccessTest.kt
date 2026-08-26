package clara.app.system.calendar

import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.jupiter.api.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class PhoneCalendarAccessTest {
	@Test
	fun `acknowledged configuration does not enqueue again`() {
		val decision =
			calendarConfigurationDeliveryDecision(
				fingerprint = "current",
				acknowledgedFingerprint = "current",
				pendingFingerprints = mapOf("old" to "previous"),
				outboxContains = { false },
			)

		assertEquals(CalendarConfigurationDelivery.ACKNOWLEDGED, decision.delivery)
		assertEquals(emptySet(), decision.staleIdemKeys)
	}

	@Test
	fun `configuration already present in the durable outbox remains pending`() {
		val decision =
			calendarConfigurationDeliveryDecision(
				fingerprint = "current",
				acknowledgedFingerprint = null,
				pendingFingerprints = mapOf("calendar-write" to "current"),
				outboxContains = { it == "calendar-write" },
			)

		assertEquals(CalendarConfigurationDelivery.PENDING, decision.delivery)
		assertEquals(emptySet(), decision.staleIdemKeys)
		assertEquals("calendar-write", decision.pendingIdemKey)
	}

	@Test
	fun `discarded or crash-lost configuration is eligible to enqueue again`() {
		val decision =
			calendarConfigurationDeliveryDecision(
				fingerprint = "current",
				acknowledgedFingerprint = "previous",
				pendingFingerprints =
					mapOf(
						"discarded" to "current",
						"unrelated" to "other",
					),
				outboxContains = { false },
			)

		assertEquals(CalendarConfigurationDelivery.NEEDS_ENQUEUE, decision.delivery)
		assertEquals(setOf("discarded"), decision.staleIdemKeys)
	}

	@Test
	fun `provider identity and metadata are preserved without title matching`() {
		val calendar = calendarFromProviderRow(row(id = "42", name = "Work"), writePermissionGranted = true)

		assertEquals("42", calendar.providerCalendarId)
		assertEquals("Work", calendar.displayName)
		assertEquals("owner@example.com", calendar.ownerAccount)
		assertEquals("Europe/Athens", calendar.timeZone)
		assertTrue(calendar.writable)
	}

	@Test
	fun `write access requires both provider contribution rights and Android permission`() {
		assertFalse(calendarFromProviderRow(row(access = 200), writePermissionGranted = true).writable)
		assertFalse(calendarFromProviderRow(row(access = 700), writePermissionGranted = false).writable)
		assertTrue(calendarFromProviderRow(row(access = 500), writePermissionGranted = true).writable)
	}

	@Test
	fun `configuration sends only calendars explicitly selected by the user`() {
		val calendars =
			listOf(
				calendarFromProviderRow(row(id = "20", name = "Private"), true),
				calendarFromProviderRow(row(id = "10", name = "Work"), true),
			)
		val payload = calendarConfigurationPayload(calendars, setOf("10", "missing"))
		val selected = payload.getValue("calendars").jsonArray

		assertEquals(1, selected.size)
		assertEquals("10", selected.single().jsonObject.getValue("provider_calendar_id").jsonPrimitive.content)
		assertTrue(selected.single().jsonObject.getValue("selected").jsonPrimitive.content.toBoolean())
	}

	@Test
	fun `empty selections are explicit and nullable provider metadata stays null`() {
		val empty = calendarConfigurationPayload(listOf(calendarFromProviderRow(row(), true)), emptySet())
		assertTrue(empty.getValue("calendars").jsonArray.isEmpty())

		val selected = calendarConfigurationPayload(listOf(calendarFromProviderRow(row(accountName = null), true)), setOf("1"))
		assertEquals(JsonNull, selected.getValue("calendars").jsonArray.single().jsonObject.getValue("account_name"))
	}

	@Test
	fun `blank provider names receive an honest stable fallback`() {
		val calendar = calendarFromProviderRow(row(id = "73", name = "  "), true)
		assertEquals("Calendar 73", calendar.displayName)
	}

	private fun row(
		id: String = "1",
		name: String? = "Calendar",
		accountName: String? = "account@example.com",
		access: Int = 700,
	) = CalendarProviderRow(
		providerCalendarId = id,
		accountName = accountName,
		accountType = "com.google",
		ownerAccount = "owner@example.com",
		displayName = name,
		color = -12_345,
		accessLevel = access,
		isPrimary = true,
		timeZone = "Europe/Athens",
	)
}
