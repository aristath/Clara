package clara.app.system.calendar

import android.content.ContentProviderOperation
import android.content.ContentUris
import android.content.ContentValues
import android.content.Context
import android.database.Cursor
import android.net.Uri
import android.provider.CalendarContract
import clara.app.system.sync.MirrorDb
import clara.pipe.core.canonical.canonicalJsonLoose
import clara.pipe.core.canonical.sha256Hex
import clara.pipe.core.canonical.toCValue
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.longOrNull
import kotlinx.serialization.json.put
import java.util.concurrent.atomic.AtomicLong

internal data class ProviderCalendarEventRow(
	val providerEventId: String,
	val title: String?,
	val description: String?,
	val location: String?,
	val allDay: Boolean,
	val dtStart: Long,
	val dtEnd: Long?,
	val duration: String?,
	val eventTimeZone: String?,
	val endTimeZone: String?,
	val rrule: String?,
	val rdate: String?,
	val exrule: String?,
	val exdate: String?,
	val availability: Int,
	val accessLevel: Int,
	val status: Int,
	val organizer: String?,
	val guestsCanModify: Boolean,
	val guestsCanInviteOthers: Boolean,
	val guestsCanSeeGuests: Boolean,
	val originalId: String?,
	val originalSyncId: String?,
	val originalInstanceTime: Long?,
	val originalAllDay: Boolean?,
	val customAppPackage: String?,
	val customAppUri: String?,
	val eventColor: Int?,
	val syncId: String? = null,
)

internal data class ProviderAttendee(
	val name: String?,
	val email: String?,
	val status: Int,
	val relationship: Int,
	val type: Int,
	val identity: String?,
	val identityNamespace: String?,
)

internal data class ProviderReminder(
	val minutes: Int,
	val method: Int,
)

internal data class ProviderExtendedProperty(
	val name: String,
	val value: String,
)

internal fun phoneCalendarEventPayload(
	row: ProviderCalendarEventRow,
	attendees: List<ProviderAttendee> = emptyList(),
	reminders: List<ProviderReminder> = emptyList(),
	extended: List<ProviderExtendedProperty> = emptyList(),
): JsonObject =
	buildJsonObject {
		val orderedAttendees = attendees.sortedBy(ProviderAttendee::canonicalKey)
		val orderedReminders = reminders.sortedWith(compareBy(ProviderReminder::minutes, ProviderReminder::method))
		val orderedExtended = extended.sortedWith(compareBy(ProviderExtendedProperty::name, ProviderExtendedProperty::value))
		put("schema_version", 1)
		put("provider_event_id", row.providerEventId)
		putNullable("sync_id", row.syncId)
		put("title", row.title.orEmpty())
		put("description", row.description.orEmpty())
		putNullable("location", row.location)
		put("all_day", row.allDay)
		put("dtstart", row.dtStart)
		putNullable("dtend", row.dtEnd)
		putNullable("duration", row.duration)
		putNullable("event_time_zone", row.eventTimeZone)
		putNullable("end_time_zone", row.endTimeZone)
		putNullable("rrule", row.rrule)
		putNullable("rdate", row.rdate)
		putNullable("exrule", row.exrule)
		putNullable("exdate", row.exdate)
		put("availability", row.availability)
		put("access_level", row.accessLevel)
		put("status", row.status)
		putNullable("organizer", row.organizer)
		put("guests_can_modify", row.guestsCanModify)
		put("guests_can_invite_others", row.guestsCanInviteOthers)
		put("guests_can_see_guests", row.guestsCanSeeGuests)
		putNullable("original_id", row.originalId)
		putNullable("original_sync_id", row.originalSyncId)
		putNullable("original_instance_time", row.originalInstanceTime)
		put("original_all_day", row.originalAllDay?.let(::JsonPrimitive) ?: JsonNull)
		putNullable("custom_app_package", row.customAppPackage)
		putNullable("custom_app_uri", row.customAppUri)
		put("conference_uri", JsonNull)
		put("event_color", row.eventColor?.let(::JsonPrimitive) ?: JsonNull)
		put(
			"attendees",
			buildJsonArray {
				orderedAttendees.forEach { attendee ->
					add(
						buildJsonObject {
							putNullable("name", attendee.name)
							putNullable("email", attendee.email)
							put("status", attendee.status)
							put("relationship", attendee.relationship)
							put("type", attendee.type)
							putNullable("identity", attendee.identity)
							putNullable("identity_namespace", attendee.identityNamespace)
						},
					)
				}
			},
		)
		put(
			"reminders",
			buildJsonArray {
				orderedReminders.forEach { reminder ->
					add(buildJsonObject { put("minutes", reminder.minutes); put("method", reminder.method) })
				}
			},
		)
		put(
			"extended",
			buildJsonObject {
				put(
					"extended_properties",
					buildJsonArray {
						orderedExtended.forEach { property ->
							add(buildJsonObject { put("name", property.name); put("value", property.value) })
						}
					},
				)
			},
		)
	}

internal fun phoneCalendarEventEtag(payload: JsonObject): String = sha256Hex(canonicalJsonLoose(toCValue(payload)))

private const val PIPE_IDEMPOTENCY_KEY_MAX_LENGTH = 64

internal fun phoneCalendarIdempotencyKey(
	operation: String,
	material: String,
): String {
	require(operation.matches(Regex("[a-z]+"))) { "Calendar idempotency operation must be lowercase letters" }
	val prefix = "calendar-$operation-"
	require(prefix.length < PIPE_IDEMPOTENCY_KEY_MAX_LENGTH) { "Calendar idempotency prefix is too long" }
	return prefix + sha256Hex(material).take(PIPE_IDEMPOTENCY_KEY_MAX_LENGTH - prefix.length)
}

data class PhoneCalendarSyncReport(
	val observed: Int = 0,
	val queuedUpserts: Int = 0,
	val queuedRemovals: Int = 0,
	val appliedWrites: Int = 0,
	val failedWrites: Int = 0,
	val errors: List<String> = emptyList(),
) {
	operator fun plus(other: PhoneCalendarSyncReport): PhoneCalendarSyncReport =
		PhoneCalendarSyncReport(
			observed + other.observed,
			queuedUpserts + other.queuedUpserts,
			queuedRemovals + other.queuedRemovals,
			appliedWrites + other.appliedWrites,
			failedWrites + other.failedWrites,
			errors + other.errors,
		)
}

private data class PendingProviderWrites(
	val linkIds: Set<String>,
	val providerEventIds: Set<String>,
)

/** Scans selected Android calendars and applies Core-owned link mutations. */
class PhoneCalendarEvents(
	context: Context,
	private val db: MirrorDb,
) {
	private val appContext = context.applicationContext
	private val resolver = appContext.contentResolver
	private val access = PhoneCalendarAccess(appContext)

	/**
	 * Device changes always reach Core before Core-owned writes are applied.
	 * This prevents an offline/concurrent phone edit from being overwritten by
	 * a stale mirror snapshot.
	 */
	fun reconcileSelectedCalendars(): PhoneCalendarSyncReport {
		val scanned = scanSelectedCalendars()
		if (scanned.errors.isNotEmpty() || db.hasUnresolvedPhoneCalendarEventChanges()) return scanned
		return scanned + applyPendingLinks()
	}

	fun scanSelectedCalendars(): PhoneCalendarSyncReport {
		val state = access.state()
		if (!state.consented || !state.readGranted || state.error != null) return PhoneCalendarSyncReport()
		val pendingByCalendar = pendingProviderWrites()
		var report = PhoneCalendarSyncReport()
		val selectedCalendars = state.calendars.filter { it.providerCalendarId in state.selectedProviderIds }
		for (calendar in selectedCalendars) {
			report += runCatching { scanCalendar(calendar.providerCalendarId, pendingByCalendar[calendar.providerCalendarId]) }.getOrElse { error ->
				PhoneCalendarSyncReport(errors = listOf(error.safeMessage()))
			}
		}
		if (selectedCalendars.isNotEmpty() && report.errors.isEmpty()) access.markCollected()
		return report
	}

	fun applyPendingLinks(): PhoneCalendarSyncReport {
		val state = access.state()
		if (!state.consented || !state.readGranted || !state.writeGranted || state.error != null) return PhoneCalendarSyncReport()
		val links = db.rows("calendarLinks").values.mapNotNull { runCatching { Json.parseToJsonElement(it).jsonObject }.getOrNull() }
		db.prunePhoneCalendarLinkWrites(links.filter { it.string("state") in setOf("pending_create", "pending_update", "pending_delete") }.mapNotNull { it.string("id") }.toSet())
		var report = PhoneCalendarSyncReport()
		for (link in links) {
			val stateName = link.string("state") ?: continue
			if (link.string("ownership") != "linked" || link.string("blocked_reason") != null) continue
			val action =
				when (stateName) {
					"pending_create" -> "create"
					"pending_update" -> "update"
					"pending_delete" -> "delete"
					else -> continue
				}
			val linkId = link.string("id") ?: continue
			val desired = link["desired_event"] as? JsonObject
			val targetCalendarId = link.string("provider_calendar_id") ?: continue
			val identity =
				if (action == "delete") {
					"delete:${link.string("provider_event_id")}"
				} else {
					"$targetCalendarId:${desired?.let(::phoneCalendarEventEtag) ?: continue}"
				}
			if (!db.claimPhoneCalendarLinkWrite(linkId, action, identity)) continue
			val outcome =
				runCatching {
					val saved = applyProviderWrite(link, action, desired)
					val calendarId = link.string("provider_calendar_id") ?: error("Calendar link provider id is missing")
					if (saved == null) {
						link.string("provider_event_id")?.let { db.removePhoneCalendarEventCache(calendarId, it) }
					} else {
						val savedId = saved.string("provider_event_id") ?: error("Saved Android calendar event id is missing")
						link.string("android_calendar_id")
							?.takeIf { it != calendarId }
							?.let { previousCalendarId -> db.removePhoneCalendarEventCache(previousCalendarId, savedId) }
						db.markPhoneCalendarEventSeen(calendarId, savedId, phoneCalendarEventEtag(saved), nextGeneration())
					}
					saved
				}
			val resultPayload =
				outcome.fold(
					onSuccess = { event ->
						buildJsonObject {
							put("link_id", linkId)
							put("action", action)
							put("success", true)
							if (event != null) put("event", event)
						}
					},
					onFailure = { error ->
						buildJsonObject {
							put("link_id", linkId)
							put("action", action)
							put("success", false)
							put("error", error.safeMessage())
						}
					},
				)
			val key = phoneCalendarIdempotencyKey("result", "$linkId:$action:$identity")
			val queued =
				db.enqueueOutbox("phone.calendar.write.result", resultPayload, key) ||
					db.outboxItem(key) != null
			if (queued) db.markPhoneCalendarLinkWriteReported(linkId, action, identity)
			report +=
				if (outcome.isSuccess && queued) PhoneCalendarSyncReport(appliedWrites = 1)
				else PhoneCalendarSyncReport(failedWrites = 1, errors = listOf(outcome.exceptionOrNull()?.safeMessage() ?: "Could not queue calendar result"))
		}
		return report
	}

	private fun pendingProviderWrites(): Map<String, PendingProviderWrites> {
		val links = db.rows("calendarLinks").values.mapNotNull { runCatching { Json.parseToJsonElement(it).jsonObject }.getOrNull() }
		return links
			.filter {
				it.string("ownership") == "linked" &&
					it.string("blocked_reason") == null &&
					it.string("state") in setOf("pending_create", "pending_update", "pending_delete")
			}
			.groupBy { it.string("provider_calendar_id").orEmpty() }
			.filterKeys(String::isNotBlank)
			.mapValues { (_, calendarLinks) ->
				PendingProviderWrites(
					linkIds = calendarLinks.mapNotNull { it.string("id") }.toSet(),
					providerEventIds = calendarLinks.mapNotNull { it.string("provider_event_id") }.toSet(),
				)
			}
	}

	private fun scanCalendar(
		providerCalendarId: String,
		pending: PendingProviderWrites?,
	): PhoneCalendarSyncReport {
		val generation = nextGeneration()
		val events = queryEvents(providerCalendarId = providerCalendarId)
		val eventIds = events.map(ProviderCalendarEventRow::providerEventId)
		val attendees = queryAttendees(eventIds)
		val reminders = queryReminders(eventIds)
		val extended = queryExtendedProperties(eventIds)
		val cached = db.phoneCalendarEventEtags(providerCalendarId)
		var queuedUpserts = 0
		for (event in events) {
			val payload =
				phoneCalendarEventPayload(
					event,
					attendees[event.providerEventId].orEmpty(),
					reminders[event.providerEventId].orEmpty(),
					extended[event.providerEventId].orEmpty(),
				)
			val etag = phoneCalendarEventEtag(payload)
			if (cached[event.providerEventId] != etag && !pending.suppresses(event, appContext.packageName)) {
				val key = phoneCalendarIdempotencyKey("upsert", "$providerCalendarId:${event.providerEventId}:$etag")
				val body = buildJsonObject { put("provider_calendar_id", providerCalendarId); put("event", payload) }
				if (!(db.enqueueOutbox("phone.calendar.event.upsert", body, key) || db.outboxItem(key) != null)) {
					error("Could not queue Android calendar event ${event.providerEventId}")
				}
				queuedUpserts += 1
			}
			db.markPhoneCalendarEventSeen(providerCalendarId, event.providerEventId, etag, generation)
		}
		var queuedRemovals = 0
		for (providerEventId in db.stalePhoneCalendarEvents(providerCalendarId, generation)) {
			if (providerEventId in pending?.providerEventIds.orEmpty()) {
				db.removePhoneCalendarEventCache(providerCalendarId, providerEventId)
				continue
			}
			val key = phoneCalendarIdempotencyKey("remove", "$providerCalendarId:$providerEventId")
			val body = buildJsonObject { put("provider_calendar_id", providerCalendarId); put("provider_event_id", providerEventId) }
			if (!(db.enqueueOutbox("phone.calendar.event.remove", body, key) || db.outboxItem(key) != null)) {
				error("Could not queue removed Android calendar event $providerEventId")
			}
			db.removePhoneCalendarEventCache(providerCalendarId, providerEventId)
			queuedRemovals += 1
		}
		return PhoneCalendarSyncReport(events.size, queuedUpserts, queuedRemovals)
	}

	private fun queryEvents(
		providerCalendarId: String? = null,
		providerEventId: String? = null,
	): List<ProviderCalendarEventRow> {
		val clauses = mutableListOf<String>()
		val args = mutableListOf<String>()
		providerCalendarId?.let { clauses += "${CalendarContract.Events.CALENDAR_ID} = ?"; args += it }
		providerEventId?.let { clauses += "${CalendarContract.Events._ID} = ?"; args += it }
		val selection = clauses.takeIf { it.isNotEmpty() }?.joinToString(" AND ")
		val cursor =
			resolver.query(
				CalendarContract.Events.CONTENT_URI,
				EVENT_PROJECTION,
				selection,
				args.toTypedArray(),
				CalendarContract.Events._ID,
			) ?: error("Android calendar provider returned no events result")
		return cursor.use { rows -> buildList { while (rows.moveToNext()) add(rows.eventRow()) } }
	}

	private fun queryAttendees(eventIds: List<String>): Map<String, List<ProviderAttendee>> =
		queryChildren(eventIds, CalendarContract.Attendees.CONTENT_URI, ATTENDEE_PROJECTION, MAX_ATTENDEES) { cursor ->
			cursor.string(CalendarContract.Attendees.EVENT_ID) to
				ProviderAttendee(
					cursor.nullableString(CalendarContract.Attendees.ATTENDEE_NAME),
					cursor.nullableString(CalendarContract.Attendees.ATTENDEE_EMAIL),
					cursor.int(CalendarContract.Attendees.ATTENDEE_STATUS),
					cursor.int(CalendarContract.Attendees.ATTENDEE_RELATIONSHIP),
					cursor.int(CalendarContract.Attendees.ATTENDEE_TYPE),
					cursor.nullableString(CalendarContract.Attendees.ATTENDEE_IDENTITY),
					cursor.nullableString(CalendarContract.Attendees.ATTENDEE_ID_NAMESPACE),
				)
		}

	private fun queryReminders(eventIds: List<String>): Map<String, List<ProviderReminder>> =
		queryChildren(eventIds, CalendarContract.Reminders.CONTENT_URI, REMINDER_PROJECTION, MAX_REMINDERS) { cursor ->
			cursor.string(CalendarContract.Reminders.EVENT_ID) to
				ProviderReminder(cursor.int(CalendarContract.Reminders.MINUTES), cursor.int(CalendarContract.Reminders.METHOD))
		}

	private fun queryExtendedProperties(eventIds: List<String>): Map<String, List<ProviderExtendedProperty>> =
		queryChildren(eventIds, CalendarContract.ExtendedProperties.CONTENT_URI, EXTENDED_PROJECTION, MAX_EXTENDED_PROPERTIES) { cursor ->
			cursor.string(CalendarContract.ExtendedProperties.EVENT_ID) to
				ProviderExtendedProperty(
					cursor.nullableString(CalendarContract.ExtendedProperties.NAME).orEmpty(),
					cursor.nullableString(CalendarContract.ExtendedProperties.VALUE).orEmpty(),
				)
		}

	private fun <T> queryChildren(
		eventIds: List<String>,
		uri: Uri,
		projection: Array<String>,
		maxPerEvent: Int,
		map: (Cursor) -> Pair<String, T>,
	): Map<String, List<T>> {
		val result = LinkedHashMap<String, MutableList<T>>()
		for (chunk in eventIds.chunked(400)) {
			if (chunk.isEmpty()) continue
			val selection = "event_id IN (${chunk.joinToString { "?" }})"
			val cursor = resolver.query(uri, projection, selection, chunk.toTypedArray(), "event_id")
				?: error("Android calendar provider returned no child result")
			cursor.use { rows ->
				while (rows.moveToNext()) {
					val (eventId, value) = map(rows)
					val values = result.getOrPut(eventId, ::mutableListOf)
					if (values.size >= maxPerEvent) error("Android calendar event $eventId has too many child records")
					values += value
				}
			}
		}
		return result
	}

	private fun applyProviderWrite(
		link: JsonObject,
		action: String,
		desired: JsonObject?,
	): JsonObject? {
		val providerEventId = link.string("provider_event_id")
		if (action == "delete") {
			providerEventId?.toLongOrNull()?.let { resolver.delete(ContentUris.withAppendedId(CalendarContract.Events.CONTENT_URI, it), null, null) }
			return null
		}
		val event = checkNotNull(desired) { "Clara did not provide the desired calendar event" }
		val eventId =
			if (action == "create") createOrRecoverEvent(link, event)
			else {
				val id = providerEventId?.toLongOrNull() ?: error("Linked Android event id is missing")
				val calendarId = link.string("provider_calendar_id")?.toLongOrNull() ?: error("Linked Android calendar id is invalid")
				updateEvent(id, event, calendarId)
				id
			}
		val row = queryEvents(providerEventId = eventId.toString()).singleOrNull() ?: error("Android did not return the saved calendar event")
		return phoneCalendarEventPayload(
			row,
			queryAttendees(listOf(eventId.toString()))[eventId.toString()].orEmpty(),
			queryReminders(listOf(eventId.toString()))[eventId.toString()].orEmpty(),
			queryExtendedProperties(listOf(eventId.toString()))[eventId.toString()].orEmpty(),
		)
	}

	private fun createOrRecoverEvent(link: JsonObject, event: JsonObject): Long {
		val calendarId = link.string("provider_calendar_id")?.toLongOrNull() ?: error("Linked Android calendar id is invalid")
		val linkId = link.string("id") ?: error("Calendar link id is missing")
		val marker = "clara://calendar/link/$linkId"
		val existing =
			resolver.query(
				CalendarContract.Events.CONTENT_URI,
				arrayOf(CalendarContract.Events._ID),
				"${CalendarContract.Events.CUSTOM_APP_PACKAGE} = ? AND ${CalendarContract.Events.CUSTOM_APP_URI} = ?",
				arrayOf(appContext.packageName, marker),
				null,
			)?.use { cursor -> if (cursor.moveToFirst()) cursor.getLong(0) else null }
		if (existing != null) {
			updateEvent(existing, event, calendarId)
			return existing
		}
		val operations = ArrayList<ContentProviderOperation>()
		val values = eventValues(event).apply {
			put(CalendarContract.Events.CALENDAR_ID, calendarId)
			put(CalendarContract.Events.CUSTOM_APP_PACKAGE, appContext.packageName)
			put(CalendarContract.Events.CUSTOM_APP_URI, marker)
		}
		operations += ContentProviderOperation.newInsert(CalendarContract.Events.CONTENT_URI).withValues(values).build()
		appendEventChildren(operations, event, eventId = null, eventBackReference = 0)
		return resolver.applyBatch(CalendarContract.AUTHORITY, operations).firstOrNull()?.uri?.lastPathSegment?.toLongOrNull()
			?: error("Android calendar provider did not create the event")
	}

	private fun eventValues(event: JsonObject): ContentValues =
		ContentValues().apply {
			put(CalendarContract.Events.TITLE, event.string("title").orEmpty())
			put(CalendarContract.Events.DESCRIPTION, event.string("description").orEmpty())
			putNullable(CalendarContract.Events.EVENT_LOCATION, event.string("location"))
			put(CalendarContract.Events.ALL_DAY, event.bool("all_day"))
			put(CalendarContract.Events.DTSTART, event.long("dtstart"))
			val recurring = event.string("rrule") != null || event.string("rdate") != null
			if (recurring) {
				putNull(CalendarContract.Events.DTEND)
				putNullable(CalendarContract.Events.DURATION, event.string("duration") ?: "PT0S")
			} else {
				putNullable(CalendarContract.Events.DTEND, event.longOrNull("dtend"))
				putNull(CalendarContract.Events.DURATION)
			}
			putNullable(CalendarContract.Events.EVENT_TIMEZONE, if (event.bool("all_day")) "UTC" else event.string("event_time_zone"))
			putNullable(CalendarContract.Events.EVENT_END_TIMEZONE, event.string("end_time_zone"))
			putNullable(CalendarContract.Events.RRULE, event.string("rrule"))
			putNullable(CalendarContract.Events.RDATE, event.string("rdate"))
			putNullable(CalendarContract.Events.EXRULE, event.string("exrule"))
			putNullable(CalendarContract.Events.EXDATE, event.string("exdate"))
			put(CalendarContract.Events.AVAILABILITY, event.int("availability"))
			put(CalendarContract.Events.STATUS, event.int("status"))
			put(CalendarContract.Events.GUESTS_CAN_MODIFY, event.bool("guests_can_modify"))
			put(CalendarContract.Events.GUESTS_CAN_INVITE_OTHERS, event.bool("guests_can_invite_others"))
			put(CalendarContract.Events.GUESTS_CAN_SEE_GUESTS, event.bool("guests_can_see_guests"))
			putNullable(CalendarContract.Events.EVENT_COLOR, event.intOrNull("event_color"))
		}

	private fun updateEvent(
		eventId: Long,
		event: JsonObject,
		providerCalendarId: Long,
	) {
		val currentRow = queryEvents(providerEventId = eventId.toString()).singleOrNull() ?: error("Android calendar event no longer exists")
		val current =
			phoneCalendarEventPayload(
				currentRow,
				queryAttendees(listOf(eventId.toString()))[eventId.toString()].orEmpty(),
				queryReminders(listOf(eventId.toString()))[eventId.toString()].orEmpty(),
				queryExtendedProperties(listOf(eventId.toString()))[eventId.toString()].orEmpty(),
			)
		val operations = ArrayList<ContentProviderOperation>()
		operations +=
			ContentProviderOperation.newUpdate(ContentUris.withAppendedId(CalendarContract.Events.CONTENT_URI, eventId))
				.withValues(eventValues(event).apply { put(CalendarContract.Events.CALENDAR_ID, providerCalendarId) })
				.withExpectedCount(1)
				.build()
		if (!sameJson(current["attendees"], event["attendees"])) {
			operations +=
				ContentProviderOperation.newDelete(CalendarContract.Attendees.CONTENT_URI)
					.withSelection("event_id = ?", arrayOf(eventId.toString()))
					.build()
			appendAttendees(operations, event, eventId = eventId, eventBackReference = null)
		}
		if (!sameJson(current["reminders"], event["reminders"])) {
			operations +=
				ContentProviderOperation.newDelete(CalendarContract.Reminders.CONTENT_URI)
					.withSelection("event_id = ?", arrayOf(eventId.toString()))
					.build()
			appendReminders(operations, event, eventId = eventId, eventBackReference = null)
		}
		resolver.applyBatch(CalendarContract.AUTHORITY, operations)
	}

	private fun appendEventChildren(
		operations: ArrayList<ContentProviderOperation>,
		event: JsonObject,
		eventId: Long?,
		eventBackReference: Int?,
	) {
		appendAttendees(operations, event, eventId, eventBackReference)
		appendReminders(operations, event, eventId, eventBackReference)
	}

	private fun appendAttendees(
		operations: ArrayList<ContentProviderOperation>,
		event: JsonObject,
		eventId: Long?,
		eventBackReference: Int?,
	) {
		(event["attendees"] as? JsonArray).orEmpty().mapNotNull(JsonElement::asObject).forEach { attendee ->
			val operation = ContentProviderOperation.newInsert(CalendarContract.Attendees.CONTENT_URI)
			operation.withEventReference(CalendarContract.Attendees.EVENT_ID, eventId, eventBackReference)
			operations +=
				operation
					.withValue(CalendarContract.Attendees.ATTENDEE_NAME, attendee.string("name"))
					.withValue(CalendarContract.Attendees.ATTENDEE_EMAIL, attendee.string("email"))
					.withValue(CalendarContract.Attendees.ATTENDEE_STATUS, attendee.int("status"))
					.withValue(CalendarContract.Attendees.ATTENDEE_RELATIONSHIP, attendee.int("relationship"))
					.withValue(CalendarContract.Attendees.ATTENDEE_TYPE, attendee.int("type"))
					.withValue(CalendarContract.Attendees.ATTENDEE_IDENTITY, attendee.string("identity"))
					.withValue(CalendarContract.Attendees.ATTENDEE_ID_NAMESPACE, attendee.string("identity_namespace"))
					.build()
		}
	}

	private fun appendReminders(
		operations: ArrayList<ContentProviderOperation>,
		event: JsonObject,
		eventId: Long?,
		eventBackReference: Int?,
	) {
		(event["reminders"] as? JsonArray).orEmpty().mapNotNull(JsonElement::asObject).forEach { reminder ->
			val operation = ContentProviderOperation.newInsert(CalendarContract.Reminders.CONTENT_URI)
			operation.withEventReference(CalendarContract.Reminders.EVENT_ID, eventId, eventBackReference)
			operations +=
				operation
					.withValue(CalendarContract.Reminders.MINUTES, reminder.int("minutes"))
					.withValue(CalendarContract.Reminders.METHOD, reminder.int("method"))
					.build()
		}
	}

	private fun Cursor.eventRow(): ProviderCalendarEventRow =
		ProviderCalendarEventRow(
			string(CalendarContract.Events._ID),
			nullableString(CalendarContract.Events.TITLE),
			nullableString(CalendarContract.Events.DESCRIPTION),
			nullableString(CalendarContract.Events.EVENT_LOCATION),
			int(CalendarContract.Events.ALL_DAY) == 1,
			long(CalendarContract.Events.DTSTART),
			nullableLong(CalendarContract.Events.DTEND),
			nullableString(CalendarContract.Events.DURATION),
			nullableString(CalendarContract.Events.EVENT_TIMEZONE),
			nullableString(CalendarContract.Events.EVENT_END_TIMEZONE),
			nullableString(CalendarContract.Events.RRULE),
			nullableString(CalendarContract.Events.RDATE),
			nullableString(CalendarContract.Events.EXRULE),
			nullableString(CalendarContract.Events.EXDATE),
			int(CalendarContract.Events.AVAILABILITY),
			int(CalendarContract.Events.ACCESS_LEVEL),
			int(CalendarContract.Events.STATUS),
			nullableString(CalendarContract.Events.ORGANIZER),
			int(CalendarContract.Events.GUESTS_CAN_MODIFY) == 1,
			int(CalendarContract.Events.GUESTS_CAN_INVITE_OTHERS) == 1,
			int(CalendarContract.Events.GUESTS_CAN_SEE_GUESTS) == 1,
			nullableString(CalendarContract.Events.ORIGINAL_ID),
			nullableString(CalendarContract.Events.ORIGINAL_SYNC_ID),
			nullableLong(CalendarContract.Events.ORIGINAL_INSTANCE_TIME),
			nullableInt(CalendarContract.Events.ORIGINAL_ALL_DAY)?.let { it == 1 },
			nullableString(CalendarContract.Events.CUSTOM_APP_PACKAGE),
			nullableString(CalendarContract.Events.CUSTOM_APP_URI),
			nullableInt(CalendarContract.Events.EVENT_COLOR),
			nullableString(CalendarContract.Events._SYNC_ID),
		)

	private fun Cursor.column(name: String) = getColumnIndexOrThrow(name)
	private fun Cursor.string(name: String) = getString(column(name))
	private fun Cursor.nullableString(name: String) = column(name).let { if (isNull(it)) null else getString(it) }
	private fun Cursor.int(name: String) = getInt(column(name))
	private fun Cursor.nullableInt(name: String) = column(name).let { if (isNull(it)) null else getInt(it) }
	private fun Cursor.long(name: String) = getLong(column(name))
	private fun Cursor.nullableLong(name: String) = column(name).let { if (isNull(it)) null else getLong(it) }

	private companion object {
		val generation = AtomicLong(System.currentTimeMillis())
		const val MAX_ATTENDEES = 500
		const val MAX_REMINDERS = 100
		const val MAX_EXTENDED_PROPERTIES = 500
		fun nextGeneration(): Long = generation.updateAndGet { previous -> maxOf(System.currentTimeMillis(), previous + 1) }

		val EVENT_PROJECTION =
			arrayOf(
				CalendarContract.Events._ID, CalendarContract.Events._SYNC_ID, CalendarContract.Events.TITLE, CalendarContract.Events.DESCRIPTION,
				CalendarContract.Events.EVENT_LOCATION, CalendarContract.Events.ALL_DAY, CalendarContract.Events.DTSTART,
				CalendarContract.Events.DTEND, CalendarContract.Events.DURATION, CalendarContract.Events.EVENT_TIMEZONE,
				CalendarContract.Events.EVENT_END_TIMEZONE, CalendarContract.Events.RRULE, CalendarContract.Events.RDATE,
				CalendarContract.Events.EXRULE, CalendarContract.Events.EXDATE, CalendarContract.Events.AVAILABILITY,
				CalendarContract.Events.ACCESS_LEVEL, CalendarContract.Events.STATUS, CalendarContract.Events.ORGANIZER,
				CalendarContract.Events.GUESTS_CAN_MODIFY, CalendarContract.Events.GUESTS_CAN_INVITE_OTHERS,
				CalendarContract.Events.GUESTS_CAN_SEE_GUESTS, CalendarContract.Events.ORIGINAL_ID,
				CalendarContract.Events.ORIGINAL_SYNC_ID, CalendarContract.Events.ORIGINAL_INSTANCE_TIME,
				CalendarContract.Events.ORIGINAL_ALL_DAY, CalendarContract.Events.CUSTOM_APP_PACKAGE,
				CalendarContract.Events.CUSTOM_APP_URI, CalendarContract.Events.EVENT_COLOR,
			)
		val ATTENDEE_PROJECTION = arrayOf(
			CalendarContract.Attendees.EVENT_ID, CalendarContract.Attendees.ATTENDEE_NAME,
			CalendarContract.Attendees.ATTENDEE_EMAIL, CalendarContract.Attendees.ATTENDEE_STATUS,
			CalendarContract.Attendees.ATTENDEE_RELATIONSHIP, CalendarContract.Attendees.ATTENDEE_TYPE,
			CalendarContract.Attendees.ATTENDEE_IDENTITY, CalendarContract.Attendees.ATTENDEE_ID_NAMESPACE,
		)
		val REMINDER_PROJECTION = arrayOf(CalendarContract.Reminders.EVENT_ID, CalendarContract.Reminders.MINUTES, CalendarContract.Reminders.METHOD)
		val EXTENDED_PROJECTION = arrayOf(CalendarContract.ExtendedProperties.EVENT_ID, CalendarContract.ExtendedProperties.NAME, CalendarContract.ExtendedProperties.VALUE)
	}
}

private fun kotlinx.serialization.json.JsonObjectBuilder.putNullable(name: String, value: String?) = put(name, value?.let(::JsonPrimitive) ?: JsonNull)
private fun kotlinx.serialization.json.JsonObjectBuilder.putNullable(name: String, value: Long?) = put(name, value?.let(::JsonPrimitive) ?: JsonNull)
private fun ContentValues.putNullable(name: String, value: String?) { if (value == null) putNull(name) else put(name, value) }
private fun ContentValues.putNullable(name: String, value: Long?) { if (value == null) putNull(name) else put(name, value) }
private fun ContentValues.putNullable(name: String, value: Int?) { if (value == null) putNull(name) else put(name, value) }
private fun ContentProviderOperation.Builder.withEventReference(
	column: String,
	eventId: Long?,
	eventBackReference: Int?,
): ContentProviderOperation.Builder =
	when {
		eventId != null -> withValue(column, eventId)
		eventBackReference != null -> withValueBackReference(column, eventBackReference)
		else -> error("Calendar event reference is missing")
	}
private fun ProviderAttendee.canonicalKey(): String =
	listOf(name, email, status, relationship, type, identity, identityNamespace).joinToString("\u0000")
private fun PendingProviderWrites?.suppresses(event: ProviderCalendarEventRow, packageName: String): Boolean {
	if (this == null) return false
	if (event.providerEventId in providerEventIds) return true
	if (event.customAppPackage != packageName) return false
	val linkId = event.customAppUri?.removePrefix("clara://calendar/link/")?.takeIf(String::isNotBlank) ?: return false
	return linkId in linkIds
}
private fun sameJson(first: JsonElement?, second: JsonElement?): Boolean =
	canonicalJsonLoose(toCValue(first ?: JsonNull)) == canonicalJsonLoose(toCValue(second ?: JsonNull))
private fun JsonElement.asObject(): JsonObject? = this as? JsonObject
private fun JsonObject.string(name: String): String? = (get(name) as? JsonPrimitive)?.contentOrNull
private fun JsonObject.int(name: String): Int = get(name)?.jsonPrimitive?.intOrNull ?: 0
private fun JsonObject.intOrNull(name: String): Int? = get(name)?.jsonPrimitive?.intOrNull
private fun JsonObject.long(name: String): Long = get(name)?.jsonPrimitive?.longOrNull ?: error("$name is required")
private fun JsonObject.longOrNull(name: String): Long? = get(name)?.jsonPrimitive?.longOrNull
private fun JsonObject.bool(name: String): Boolean = get(name)?.jsonPrimitive?.booleanOrNull == true
private fun Throwable.safeMessage(): String = (message ?: javaClass.simpleName).take(2_000)
