package clara.app.system.notifications

import android.content.Intent
import java.time.LocalDateTime
import java.time.ZoneId
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

class ReminderSchedulerTest {
	private val zone = ZoneId.of("Europe/Athens")

	@Test
	fun `only explicitly reminded incomplete todos are planned`() {
		val now = localMillis(2026, 8, 26, 10, 0)
		val rows =
			listOf(
				"""{"id":1,"title":"Call bank","done":false,"due_at":"{\"year\":2026,\"month\":8,\"day\":26,\"hour\":12,\"minute\":0}","metadata":"{\"reminderMinutesBefore\":60}"}""",
				"""{"id":2,"title":"Dated only","done":false,"due_at":{"year":2026,"month":8,"day":26,"hour":13,"minute":0},"metadata":"{}"}""",
				"""{"id":3,"title":"Already done","done":true,"due_at":{"year":2026,"month":8,"day":26,"hour":14,"minute":0},"metadata":{"reminderMinutesBefore":0}}""",
			)

		val reminders = planReminders(rows, emptyList(), now, zone)

		assertEquals(1, reminders.size)
		assertEquals("todo:1", reminders.single().key)
		assertEquals(localMillis(2026, 8, 26, 11, 0), reminders.single().triggerAt)
		assertEquals("Due in 1 hour", reminders.single().body)
	}

	@Test
	fun `todo reminders honor their stored time zone and ignore archived work`() {
		val now = localMillis(2026, 8, 26, 10, 0)
		val rows =
			listOf(
				"""{"id":1,"title":"Remote call","done":false,"due_at":{"year":2026,"month":8,"day":26,"hour":12,"minute":0,"timeZone":"UTC"},"metadata":{"reminderMinutesBefore":0}}""",
				"""{"id":2,"title":"Archived","done":false,"archived_at":1,"due_at":{"year":2026,"month":8,"day":26,"hour":14,"minute":0},"metadata":{"reminderMinutesBefore":0}}""",
			)

		val reminder = planReminders(rows, emptyList(), now, zone).single()

		assertEquals(LocalDateTime.of(2026, 8, 26, 12, 0).atZone(ZoneId.of("UTC")).toInstant().toEpochMilli(), reminder.triggerAt)
		assertEquals("todo:1", reminder.key)
	}

	@Test
	fun `plans the next recurring calendar occurrence`() {
		val now = localMillis(2026, 8, 26, 12, 0)
		val rows =
			listOf(
				"""{"id":8,"title":"Standup","all_day":false,"at":"{\"year\":2026,\"month\":8,\"day\":25,\"hour\":9,\"minute\":0,\"timeZone\":\"Europe/Athens\"}","metadata":"{\"reminderMinutesBefore\":10}","recurrence":"{\"frequency\":\"daily\"}"}""",
			)

		val reminder = planReminders(emptyList(), rows, now, zone).single()

		assertEquals("event", reminder.type)
		assertEquals(localMillis(2026, 8, 27, 8, 50), reminder.triggerAt)
		assertTrue(reminder.key.startsWith("event:8:"))
	}

	@Test
	fun `all-day reminders fire at local nine in the morning`() {
		val now = localMillis(2026, 8, 25, 10, 0)
		val row =
			"""{"id":4,"title":"Holiday","all_day":true,"at":{"year":2026,"month":8,"day":26,"timeZone":"Europe/Athens"},"metadata":{"reminderMinutesBefore":0},"recurrence":null}"""

		val reminder = planReminders(emptyList(), listOf(row), now, zone).single()

		assertEquals(localMillis(2026, 8, 26, 9, 0), reminder.triggerAt)
		assertEquals("Today now", reminder.body)
	}

	@Test
	fun `lead labels remain human readable`() {
		assertEquals("Starts now", reminderLeadText("Starts", 0))
		assertEquals("Starts in 10 minutes", reminderLeadText("Starts", 10))
		assertEquals("Starts in 2 hours", reminderLeadText("Starts", 120))
		assertEquals("Starts in 2 days", reminderLeadText("Starts", 2880))
	}

	@Test
	fun `todo completion checks current dependency state`() {
		val blocked =
			listOf(
				"""{"id":1,"done":false}""",
				"""{"id":2,"done":false,"dependencyIds":[1]}""",
			)
		val ready =
			listOf(
				"""{"id":1,"done":true}""",
				"""{"id":2,"done":false,"dependencyIds":"[1]"}""",
			)

		assertEquals(false, todoCanComplete(blocked, 2))
		assertEquals(true, todoCanComplete(ready, 2))
		assertEquals(false, todoCanComplete(ready, 99))
		assertEquals(false, todoCanComplete(listOf("""{"id":2,"done":false,"archived_at":1}"""), 2))
	}

	@Test
	fun `snoozed reminder payload round trips without storing its schedule twice`() {
		val reminder = ReminderSpec("snooze:todo:7", "todo", 7, "Call bank", "Due now", 1234, "TODOS")
		assertEquals(reminder.copy(key = "stored", triggerAt = 0), parseStoredReminder(storedReminder(reminder)))
	}

	@Test
	fun `reminders restore after reboot upgrade and every wall-clock change`() {
		for (
			action in
				listOf(
					Intent.ACTION_BOOT_COMPLETED,
					Intent.ACTION_MY_PACKAGE_REPLACED,
					Intent.ACTION_TIME_CHANGED,
					Intent.ACTION_TIMEZONE_CHANGED,
					Intent.ACTION_DATE_CHANGED,
				)
		) {
			assertEquals(true, shouldRestoreReminders(action), action)
		}
		assertEquals(false, shouldRestoreReminders(Intent.ACTION_SCREEN_ON))
		assertEquals(false, shouldRestoreReminders(null))
	}

	private fun localMillis(year: Int, month: Int, day: Int, hour: Int, minute: Int): Long =
		LocalDateTime.of(year, month, day, hour, minute).atZone(zone).toInstant().toEpochMilli()
}
