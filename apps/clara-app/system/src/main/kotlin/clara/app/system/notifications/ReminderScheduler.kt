package clara.app.system.notifications

import android.app.AlarmManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.provider.Settings
import clara.app.system.sync.MirrorDb
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.longOrNull
import kotlinx.serialization.json.put
import java.time.DateTimeException
import java.time.LocalDate
import java.time.LocalDateTime
import java.time.LocalTime
import java.time.ZoneId
import java.time.ZonedDateTime

data class ReminderSpec(
	val key: String,
	val type: String,
	val entityId: Long,
	val title: String,
	val body: String,
	val triggerAt: Long,
	val destination: String,
)

object ReminderScheduler {
	const val ACTION_FIRE = "clara.app.action.REMINDER"
	const val EXTRA_KEY = "clara.reminder_key"
	const val EXTRA_TYPE = "clara.reminder_type"
	const val EXTRA_ENTITY_ID = "clara.reminder_entity_id"
	const val EXTRA_TITLE = "clara.reminder_title"
	const val EXTRA_BODY = "clara.reminder_body"
	const val EXTRA_DESTINATION = "clara.reminder_destination"

	fun reconcile(
		context: Context,
		db: MirrorDb,
		now: Long = System.currentTimeMillis(),
		force: Boolean = false,
	): Int {
		val desired =
			planReminders(
				todoRows = db.projectedRows("todos").map(JsonObject::toString),
				eventRows = db.projectedRows("events").map(JsonObject::toString),
				now = now,
			).associateBy(ReminderSpec::key)
		val existing = db.scheduledReminders()
		for ((key, triggerAt) in existing) {
			val next = desired[key]
			if (force || next == null || next.triggerAt != triggerAt) {
				cancel(context, key)
				db.removeScheduledReminder(key)
			}
		}
		var scheduled = 0
		for ((key, reminder) in desired) {
			if (!force && existing[key] == reminder.triggerAt) continue
			schedule(context, reminder)
			db.setScheduledReminder(key, reminder.triggerAt)
			scheduled += 1
		}
		for ((key, stored) in db.snoozedReminders()) {
			val reminder = parseStoredReminder(stored.second)?.copy(key = key, triggerAt = stored.first)
			if (reminder == null || reminder.triggerAt <= now) {
				cancel(context, key)
				db.removeSnoozedReminder(key)
			} else if (force) {
				schedule(context, reminder)
				scheduled += 1
			}
		}
		return scheduled
	}

	fun exactAlarmsAvailable(context: Context): Boolean =
		context.getSystemService(AlarmManager::class.java).canScheduleExactAlarms()

	fun requestExactAlarmAccess(context: Context) {
		if (exactAlarmsAvailable(context)) return
		context.startActivity(
			Intent(Settings.ACTION_REQUEST_SCHEDULE_EXACT_ALARM, Uri.parse("package:${context.packageName}")).apply {
				addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
			},
		)
	}

	fun snooze(
		context: Context,
		db: MirrorDb,
		reminder: ReminderSpec,
		now: Long = System.currentTimeMillis(),
	): Boolean {
		val snoozed = reminder.copy(key = "snooze:${reminder.key}", triggerAt = now + 10 * 60_000L)
		if (!db.setSnoozedReminder(snoozed.key, snoozed.triggerAt, storedReminder(snoozed))) return false
		return runCatching {
			schedule(context, snoozed)
			true
		}.getOrElse {
			db.removeSnoozedReminder(snoozed.key)
			false
		}
	}

	internal fun pendingIntent(
		context: Context,
		reminder: ReminderSpec,
		flags: Int = PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
	): PendingIntent =
		PendingIntent.getBroadcast(
			context,
			stableReminderId(reminder.key),
			Intent(context, ReminderReceiver::class.java).apply {
				action = ACTION_FIRE
				data = Uri.parse("clara-app://reminder/${Uri.encode(reminder.key)}")
				putExtra(EXTRA_KEY, reminder.key)
				putExtra(EXTRA_TYPE, reminder.type)
				putExtra(EXTRA_ENTITY_ID, reminder.entityId)
				putExtra(EXTRA_TITLE, reminder.title)
				putExtra(EXTRA_BODY, reminder.body)
				putExtra(EXTRA_DESTINATION, reminder.destination)
			},
			flags,
		)

	private fun schedule(context: Context, reminder: ReminderSpec) {
		val manager = context.getSystemService(AlarmManager::class.java)
		val pending = pendingIntent(context, reminder)
		if (manager.canScheduleExactAlarms()) {
			manager.setExactAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, reminder.triggerAt, pending)
		} else {
			manager.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, reminder.triggerAt, pending)
		}
	}

	private fun cancel(context: Context, key: String) {
		val placeholder = ReminderSpec(key, "todo", 0, "", "", 0, "TODOS")
		val pending =
			PendingIntent.getBroadcast(
				context,
				stableReminderId(key),
				Intent(context, ReminderReceiver::class.java).apply {
					action = ACTION_FIRE
					data = Uri.parse("clara-app://reminder/${Uri.encode(placeholder.key)}")
				},
				PendingIntent.FLAG_NO_CREATE or PendingIntent.FLAG_IMMUTABLE,
			) ?: return
		context.getSystemService(AlarmManager::class.java).cancel(pending)
		pending.cancel()
	}
}

internal fun planReminders(
	todoRows: Collection<String>,
	eventRows: Collection<String>,
	now: Long,
	defaultZone: ZoneId = ZoneId.systemDefault(),
): List<ReminderSpec> =
	(todoRows.mapNotNull { todoReminder(it, now, defaultZone) } +
		eventRows.mapNotNull { eventReminder(it, now, defaultZone) })
		.sortedWith(compareBy(ReminderSpec::triggerAt).thenBy(ReminderSpec::key))

private fun todoReminder(raw: String, now: Long, zone: ZoneId): ReminderSpec? {
	val row = parseRow(raw) ?: return null
	if (row.boolean("done") == true) return null
	if (row.long("archived_at") != null || row.long("archivedAt") != null || row.boolean("archived") == true) return null
	val metadata = row.objectField("metadata") ?: return null
	val lead = metadata.int("reminderMinutesBefore") ?: return null
	if (lead < 0) return null
	val due = row.objectField("due_at", "dueAt") ?: return null
	val date = due.localDateTime() ?: return null
	val dueZone = due.string("timeZone")?.let { runCatching { ZoneId.of(it) }.getOrNull() } ?: zone
	val trigger = date.atZone(dueZone).minusMinutes(lead.toLong()).toInstant().toEpochMilli()
	if (trigger <= now) return null
	val id = row.long("id") ?: return null
	val title = row.string("title")?.trim().orEmpty().ifBlank { "Todo reminder" }
	return ReminderSpec(
		key = "todo:$id",
		type = "todo",
		entityId = id,
		title = title,
		body = reminderLeadText("Due", lead),
		triggerAt = trigger,
		destination = "TODOS",
	)
}

private fun eventReminder(raw: String, now: Long, defaultZone: ZoneId): ReminderSpec? {
	val row = parseRow(raw) ?: return null
	val metadata = row.objectField("metadata") ?: return null
	val lead = metadata.int("reminderMinutesBefore") ?: return null
	if (lead < 0) return null
	val at = row.objectField("at") ?: return null
	val zone = at.string("timeZone")?.let { runCatching { ZoneId.of(it) }.getOrNull() } ?: defaultZone
	val allDay = row.boolean("all_day", "allDay") == true
	var start = at.localDateTime() ?: return null
	if (allDay) start = start.toLocalDate().atTime(LocalTime.of(9, 0))
	var occurrence = start.atZone(zone)
	val frequency = row.objectField("recurrence")?.string("frequency")
	while (occurrence.minusMinutes(lead.toLong()).toInstant().toEpochMilli() <= now) {
		occurrence = nextOccurrence(occurrence, frequency) ?: return null
	}
	val id = row.long("id") ?: return null
	val trigger = occurrence.minusMinutes(lead.toLong()).toInstant().toEpochMilli()
	val title = row.string("title")?.trim().orEmpty().ifBlank { "Calendar reminder" }
	return ReminderSpec(
		key = "event:$id:${occurrence.toInstant().toEpochMilli()}",
		type = "event",
		entityId = id,
		title = title,
		body = reminderLeadText(if (allDay) "Today" else "Starts", lead),
		triggerAt = trigger,
		destination = "CALENDAR",
	)
}

private fun nextOccurrence(current: ZonedDateTime, frequency: String?): ZonedDateTime? =
	when (frequency) {
		"daily" -> current.plusDays(1)
		"weekly" -> current.plusWeeks(1)
		"monthly" -> current.plusMonths(1)
		else -> null
	}

internal fun reminderLeadText(prefix: String, minutes: Int): String =
	when {
		minutes == 0 -> "$prefix now"
		minutes % 1440 == 0 -> "$prefix in ${minutes / 1440} ${if (minutes == 1440) "day" else "days"}"
		minutes % 60 == 0 -> "$prefix in ${minutes / 60} ${if (minutes == 60) "hour" else "hours"}"
		else -> "$prefix in $minutes minutes"
	}

internal fun stableReminderId(key: String): Int = (key.hashCode() and 0x7fff_ffff).coerceAtLeast(2)

internal fun storedReminder(reminder: ReminderSpec): String =
	buildJsonObject {
		put("type", reminder.type)
		put("entityId", reminder.entityId)
		put("title", reminder.title)
		put("body", reminder.body)
		put("destination", reminder.destination)
	}.toString()

internal fun parseStoredReminder(payload: String): ReminderSpec? {
	val row = parseRow(payload) ?: return null
	val type = row.string("type") ?: return null
	val entityId = row.long("entityId")?.takeIf { it != 0L } ?: return null
	val title = row.string("title")?.takeIf(String::isNotBlank) ?: return null
	val body = row.string("body")?.takeIf(String::isNotBlank) ?: return null
	val destination = row.string("destination")?.takeIf(String::isNotBlank) ?: return null
	return ReminderSpec("stored", type, entityId, title, body, 0, destination)
}

private fun parseRow(raw: String): JsonObject? = runCatching { Json.parseToJsonElement(raw) as? JsonObject }.getOrNull()

internal fun todoCanComplete(todoRows: Collection<String>, todoId: Long): Boolean {
	val rows = todoRows.mapNotNull(::parseRow)
	val target = rows.firstOrNull { it.long("id") == todoId } ?: return false
	if (target.boolean("done") == true) return false
	if (target.long("archived_at") != null || target.long("archivedAt") != null || target.boolean("archived") == true) return false
	val doneById = rows.mapNotNull { row -> row.long("id")?.let { it to (row.boolean("done") == true) } }.toMap()
	return target.arrayField("dependency_ids", "dependencyIds").all { dependencyId -> doneById[dependencyId] == true }
}

private fun JsonObject.arrayField(vararg names: String): List<Long> {
	for (name in names) {
		val array =
			when (val value = this[name]) {
				is JsonArray -> value
				is JsonPrimitive -> runCatching { Json.parseToJsonElement(value.content) as? JsonArray }.getOrNull()
				else -> null
			} ?: continue
		return array.mapNotNull { (it as? JsonPrimitive)?.longOrNull }
	}
	return emptyList()
}

private fun JsonObject.objectField(vararg names: String): JsonObject? {
	for (name in names) {
		when (val value = this[name]) {
			is JsonObject -> return value
			is JsonPrimitive ->
				runCatching { Json.parseToJsonElement(value.content) as? JsonObject }.getOrNull()?.let { return it }
			else -> Unit
		}
	}
	return null
}

private fun JsonObject.string(name: String): String? = (this[name] as? JsonPrimitive)?.content

private fun JsonObject.long(name: String): Long? = (this[name] as? JsonPrimitive)?.longOrNull

private fun JsonObject.int(name: String): Int? = (this[name] as? JsonPrimitive)?.intOrNull

private fun JsonObject.boolean(vararg names: String): Boolean? {
	for (name in names) {
		val value = this[name] as? JsonPrimitive ?: continue
		value.booleanOrNull?.let { return it }
		value.intOrNull?.let { return it != 0 }
	}
	return null
}

private fun JsonObject.localDateTime(): LocalDateTime? {
	return try {
		LocalDateTime.of(
			int("year") ?: return null,
			int("month") ?: return null,
			int("day") ?: return null,
			int("hour") ?: 0,
			int("minute") ?: 0,
			int("second") ?: 0,
		)
	} catch (_: DateTimeException) {
		null
	}
}
