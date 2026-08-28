package clara.app.system.automation

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import org.junit.jupiter.api.Test
import java.time.Instant
import kotlin.test.assertEquals
import kotlin.test.assertTrue

class AutomationLocalScheduleTest {
	private val device = "phone-public-key"

	@Test
	fun `time planning catches up only the latest DST-safe occurrence and schedules the next`() {
		val rule =
			grantedRule(
				1,
				"""{"kind":"time","at":{"year":2026,"month":3,"day":28,"hour":9,"minute":0,"timeZone":"Europe/Athens"},"recurrence":{"@type":"RecurrenceRule","frequency":"daily"}}""",
			)
		val now = epoch("2026-03-30T06:05:00Z")

		val plan = planAutomationLocalSchedule(listOf(rule), emptyList(), emptyList(), emptyList(), emptyList(), device, now)

		assertEquals(listOf(epoch("2026-03-30T06:00:00Z")), plan.due.map(AutomationLocalEvent::occurredAt))
		assertEquals(listOf(epoch("2026-03-31T06:00:00Z")), plan.future.map(AutomationLocalEvent::occurredAt))
		assertEquals(30, plan.due.single().payload.getValue("at").jsonObjectValue().getValue("day").toString().toInt())
		assertTrue(plan.errors.isEmpty())
	}

	@Test
	fun `todo planning uses Core stable identity payload and tag filters`() {
		val rule =
			grantedRule(
				2,
				"""{"kind":"todo","event":"due","minutesBefore":30,"tags":["calls"]}""",
			)
		val now = epoch("2026-08-28T09:00:00Z")
		val matching =
			"""{"id":7,"title":"Call dentist","description":"Confirm appointment","done":0,"priority":"normal","tags":["Calls","health"],"dependencies":[2],"due_at":{"year":2026,"month":8,"day":28,"hour":9,"minute":30,"timeZone":"UTC"},"metadata":{},"archived_at":null}"""
		val ignored =
			"""{"id":8,"title":"Buy milk","description":"","done":0,"priority":"normal","tags":["errands"],"dependencies":[],"due_at":{"year":2026,"month":8,"day":28,"hour":9,"minute":30,"timeZone":"UTC"},"metadata":{},"archived_at":null}"""

		val plan = planAutomationLocalSchedule(listOf(rule), listOf(matching, ignored), emptyList(), emptyList(), emptyList(), device, now)

		val event = plan.due.single()
		assertEquals("todo-due:${rule.id}:7:${now + 30 * 60_000}:30", event.id)
		assertEquals(now, event.occurredAt)
		assertEquals("Call dentist", event.payload.getValue("title").toString().trim('"'))
		assertEquals("[2]", event.payload.getValue("dependencyIds").toString())
		assertTrue(plan.future.isEmpty())
	}

	@Test
	fun `calendar planning selects the linked Android calendar and latest missed recurrence`() {
		val rule =
			grantedRule(
				3,
				"""{"kind":"calendar","event":"starting","minutesBefore":15,"query":"dentist","calendarIds":["10"]}""",
			)
		val now = epoch("2026-03-29T05:45:00Z")
		val item =
			"""{"id":9,"title":"Dentist appointment","description":"Cleaning","all_day":0,"at":{"year":2026,"month":3,"day":28,"hour":9,"minute":0,"timeZone":"Europe/Athens"},"duration":"PT1H","recurrence":{"@type":"RecurrenceRule","frequency":"daily","count":3},"metadata":{"location":"Athens clinic"}}"""
		val link =
			"""{"id":"link-1","provider_calendar_id":"10","entity_type":"event","entity_id":9,"state":"active"}"""
		val calendar = """{"id":"10","provider_calendar_id":"10","selected":true,"available":true}"""

		val plan =
			planAutomationLocalSchedule(
				listOf(rule),
				emptyList(),
				listOf(item),
				listOf(link),
				listOf(calendar),
				device,
				now,
			)

		val event = plan.due.single()
		assertEquals("calendar-start:${rule.id}:9:${epoch("2026-03-29T06:00:00Z")}:15", event.id)
		assertEquals("10", event.payload.getValue("calendarId").toString().trim('"'))
		assertEquals("android_calendar", event.payload.getValue("source").toString().trim('"'))
		assertEquals("Athens clinic", event.payload.getValue("location").toString().trim('"'))
		assertEquals(now + DEFAULT_AUTOMATION_RESCAN_MS, plan.rescanAt)
		assertTrue(plan.errors.isEmpty())
	}

	private fun grantedRule(index: Int, trigger: String): AutomationRule {
		val base =
			parseAutomationRule(
				json(
					"""{"id":"91000000-0000-4000-8000-${index.toString().padStart(12, '0')}","name":"Rule $index","enabled":true,"scope":"device","trigger":$trigger,"action":{"kind":"notify","title":"Ready","body":"Done"},"authority":"execution","cooldown_ms":0,"retention_days":30,"created_by":"user:user-1","created_at":1,"updated_at":2,"revision":7,"archived_at":null,"last_fired_at":null,"local_execution":null}""",
				),
			) ?: error("expected rule")
		return base.copy(
			localExecution =
				AutomationLocalGrant(
					"92000000-0000-4000-8000-${index.toString().padStart(12, '0')}",
					base.revision,
					automationLocalRuleDigest(base, device),
					1,
				),
		)
	}

	private fun json(value: String): JsonObject = Json.parseToJsonElement(value) as JsonObject
	private fun kotlinx.serialization.json.JsonElement.jsonObjectValue(): JsonObject = this as JsonObject
	private fun epoch(value: String): Long = Instant.parse(value).toEpochMilli()
}
