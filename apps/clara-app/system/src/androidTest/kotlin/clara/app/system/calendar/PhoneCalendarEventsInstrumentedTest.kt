package clara.app.system.calendar

import android.Manifest
import android.content.ContentUris
import android.content.ContentValues
import android.content.Context
import android.net.Uri
import android.provider.CalendarContract
import androidx.test.core.app.ApplicationProvider
import androidx.test.platform.app.InstrumentationRegistry
import androidx.test.ext.junit.runners.AndroidJUnit4
import clara.app.system.security.SensitivePayloadCodec
import clara.app.system.sync.MirrorDb
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class PhoneCalendarEventsInstrumentedTest {
	private lateinit var context: Context
	private var calendarId: Long = -1
	private var secondCalendarId: Long = -1

	@Before
	fun setUp() {
		context = ApplicationProvider.getApplicationContext()
		InstrumentationRegistry.getInstrumentation().uiAutomation.grantRuntimePermission(context.packageName, Manifest.permission.READ_CALENDAR)
		InstrumentationRegistry.getInstrumentation().uiAutomation.grantRuntimePermission(context.packageName, Manifest.permission.WRITE_CALENDAR)
		context.deleteDatabase(MirrorDb.NAME)
		SensitivePayloadCodec.clear(context)
		context.getSharedPreferences(CALENDAR_PREFERENCES, Context.MODE_PRIVATE).edit().clear().commit()
		calendarId = createCalendar()
		context.getSharedPreferences(CALENDAR_PREFERENCES, Context.MODE_PRIVATE).edit()
			.putBoolean("consented", true)
			.putStringSet("selected_provider_ids", setOf(calendarId.toString()))
			.commit()
	}

	@After
	fun tearDown() {
		if (calendarId > 0) context.contentResolver.delete(syncAdapterUri(ContentUris.withAppendedId(CalendarContract.Calendars.CONTENT_URI, calendarId)), null, null)
		if (secondCalendarId > 0) context.contentResolver.delete(syncAdapterUri(ContentUris.withAppendedId(CalendarContract.Calendars.CONTENT_URI, secondCalendarId)), null, null)
		context.deleteDatabase(MirrorDb.NAME)
		SensitivePayloadCodec.clear(context)
		context.getSharedPreferences(CALENDAR_PREFERENCES, Context.MODE_PRIVATE).edit().clear().commit()
	}

	@Test
	fun selectedCalendarChangesAreQueuedOnceAndDeletionIsObservedOnlyAfterACompleteScan() {
		val eventId = createProviderEvent("Provider event")
		createAttendee(eventId, "user-1@example.invalid")
		createReminder(eventId, 15)

		MirrorDb(context).use { db ->
			val events = PhoneCalendarEvents(context, db)
			assertEquals(PhoneCalendarSyncReport(observed = 1, queuedUpserts = 1), events.scanSelectedCalendars())
			assertEquals(PhoneCalendarSyncReport(observed = 1), events.scanSelectedCalendars())
			val first = db.pendingOutbox().single()
			assertEquals("phone.calendar.event.upsert", first.op)
			val payload = Json.parseToJsonElement(first.payload).jsonObject
			assertEquals(calendarId.toString(), payload.getValue("provider_calendar_id").jsonPrimitive.content)
			assertEquals("Provider event", payload.getValue("event").jsonObject.getValue("title").jsonPrimitive.content)

			context.contentResolver.update(
				ContentUris.withAppendedId(CalendarContract.Events.CONTENT_URI, eventId),
				ContentValues().apply { put(CalendarContract.Events.TITLE, "Changed elsewhere") },
				null,
				null,
			)
			assertEquals(PhoneCalendarSyncReport(observed = 1, queuedUpserts = 1), events.scanSelectedCalendars())
			assertEquals(2, db.pendingOutbox().count { it.op == "phone.calendar.event.upsert" })

			context.contentResolver.delete(ContentUris.withAppendedId(CalendarContract.Events.CONTENT_URI, eventId), null, null)
			assertEquals(PhoneCalendarSyncReport(queuedRemovals = 1), events.scanSelectedCalendars())
			assertEquals(1, db.pendingOutbox().count { it.op == "phone.calendar.event.remove" })
		}
	}

	@Test
	fun successfulCollectionAndPipeAcknowledgementRemainVisibleAcrossAccessInstances() {
		createProviderEvent("Visible status")
		val collectedBefore = System.currentTimeMillis()
		MirrorDb(context).use { db ->
			assertTrue(PhoneCalendarEvents(context, db).scanSelectedCalendars().errors.isEmpty())
		}
		val afterCollection = PhoneCalendarAccess(context).state()
		assertTrue(afterCollection.lastCollectedAt != null && afterCollection.lastCollectedAt >= collectedBefore)

		PhoneCalendarAccess(context).markSynced(at = 123_456)
		assertEquals(123_456L, PhoneCalendarAccess(context).state().lastSyncedAt)
	}

	@Test
	fun calendarConfigurationIsSuppressedOnlyAfterDurableQueueingOrCoreAcknowledgement() {
		MirrorDb(context).use { db ->
			val access = PhoneCalendarAccess(context)
			assertEquals(CalendarConfigurationResult.QUEUED, access.configure(setOf(calendarId.toString())))
			val queued = db.pendingOutbox().single { it.op == "phone.calendar.configure" }
			assertEquals(CalendarConfigurationResult.UNCHANGED, access.configure(setOf(calendarId.toString())))

			access.markConfigurationAcknowledged(queued.idemKey, db)
			db.outboxAcked(queued.idemKey)

			assertEquals(CalendarConfigurationResult.UNCHANGED, access.configure(setOf(calendarId.toString())))
			assertTrue(db.pendingOutbox().none { it.op == "phone.calendar.configure" })
		}
	}

	@Test
	fun discardedCalendarConfigurationCanBeQueuedAgainAndAcknowledgedFromItsOutboxPayload() {
		MirrorDb(context).use { db ->
			val access = PhoneCalendarAccess(context)
			assertEquals(CalendarConfigurationResult.QUEUED, access.configure(setOf(calendarId.toString())))
			val discarded = db.pendingOutbox().single { it.op == "phone.calendar.configure" }
			db.outboxError(discarded.idemKey, "rejected", retryable = false)
			assertTrue(db.discardOutbox(discarded.idemKey))

			assertEquals(CalendarConfigurationResult.QUEUED, access.configure(setOf(calendarId.toString())))
			val recovered = db.pendingOutbox().single { it.op == "phone.calendar.configure" }
			assertTrue(recovered.idemKey != discarded.idemKey)

			// Simulate preference loss after the durable insert. The acknowledgement
			// can recover the fingerprint from the still-present encrypted outbox row.
			context.getSharedPreferences(CALENDAR_PREFERENCES, Context.MODE_PRIVATE)
				.edit()
				.remove("pending_configuration_fingerprint_v2:${recovered.idemKey}")
				.commit()
			access.markConfigurationAcknowledged(recovered.idemKey, db)
			db.outboxAcked(recovered.idemKey)

			assertEquals(CalendarConfigurationResult.UNCHANGED, access.configure(setOf(calendarId.toString())))
		}
	}

	@Test
	fun disablingCalendarLinkageCancelsCollectedChangesButRetainsSelectionAndRestorableLinks() {
		MirrorDb(context).use { db ->
			db.replaceRows(
				"calendarLinks",
				mapOf("calendarLinks:retained" to link("retained", "active", "42", null).toString()),
			)
			db.enqueueOutbox(
				"phone.calendar.event.upsert",
				buildJsonObject { put("provider_calendar_id", calendarId.toString()); put("event", phoneEventForQueue("42")) },
				"collected-change",
			)
			db.markPhoneCalendarEventSeen(calendarId.toString(), "42", "etag", generation = 1)
			assertTrue(db.claimPhoneCalendarLinkWrite("retained", "update", "etag"))

			assertEquals(CalendarConfigurationResult.QUEUED, PhoneCalendarAccess(context).disable())

			val preferences = context.getSharedPreferences(CALENDAR_PREFERENCES, Context.MODE_PRIVATE)
			assertEquals(false, preferences.getBoolean("consented", true))
			assertEquals(setOf(calendarId.toString()), preferences.getStringSet("selected_provider_ids", emptySet()))
			val remaining = db.pendingOutbox().single()
			assertEquals("phone.calendar.configure", remaining.op)
			assertTrue(Json.parseToJsonElement(remaining.payload).jsonObject.getValue("calendars").let { it is kotlinx.serialization.json.JsonArray && it.isEmpty() })
			assertTrue(db.phoneCalendarEventEtags(calendarId.toString()).isEmpty())
			assertTrue(db.claimPhoneCalendarLinkWrite("retained", "update", "etag"))
			assertEquals(1, db.rows("calendarLinks").size)
		}
	}

	@Test
	fun deletingCalendarDataQueuesCorePurgeAndNeverTouchesAndroidProviderEvents() {
		val providerEventId = createProviderEvent("Must remain on Android")
		MirrorDb(context).use { db ->
			db.replaceRows(
				"deviceCalendars",
				mapOf("deviceCalendars:$calendarId" to buildJsonObject { put("provider_calendar_id", calendarId.toString()) }.toString()),
			)
			db.replaceRows(
				"calendarLinks",
				mapOf("calendarLinks:forgotten" to link("forgotten", "active", providerEventId.toString(), null).toString()),
			)

			assertEquals(CalendarConfigurationResult.QUEUED, PhoneCalendarAccess(context).deleteData())

			assertTrue(context.getSharedPreferences(CALENDAR_PREFERENCES, Context.MODE_PRIVATE).all.isEmpty())
			assertTrue(db.rows("deviceCalendars").isEmpty())
			assertTrue(db.rows("calendarLinks").isEmpty())
			val purge = db.pendingOutbox().single()
			assertEquals("phone.calendar.purge", purge.op)
			assertEquals("all", Json.parseToJsonElement(purge.payload).jsonObject.getValue("scope").jsonPrimitive.content)
			assertEquals("Must remain on Android", providerEventTitle(providerEventId.toString()))
			assertEquals(MirrorDb.PhoneCalendarDataSummary(pendingChanges = 1), db.phoneCalendarDataSummary())
		}
	}

	@Test
	fun recurrenceSetsAndDetachedExceptionsAreReadFromTheRealProviderWithoutFieldLoss() {
		val start = 1_787_814_000_000L
		val masterId =
			context.contentResolver.insert(
				CalendarContract.Events.CONTENT_URI,
				ContentValues().apply {
					put(CalendarContract.Events.CALENDAR_ID, calendarId)
					put(CalendarContract.Events.TITLE, "Recurring provider event")
					put(CalendarContract.Events.DTSTART, start)
					put(CalendarContract.Events.DURATION, "PT1H")
					put(CalendarContract.Events.EVENT_TIMEZONE, "Europe/Athens")
					put(CalendarContract.Events.RRULE, "FREQ=DAILY;COUNT=3")
					put(CalendarContract.Events.STATUS, CalendarContract.Events.STATUS_CONFIRMED)
				},
			)?.lastPathSegment?.toLongOrNull() ?: error("Could not create recurring provider event")
		assertEquals(
			1,
			context.contentResolver.update(
				ContentUris.withAppendedId(CalendarContract.Events.CONTENT_URI, masterId),
				ContentValues().apply {
					put(CalendarContract.Events.RDATE, "UTC;20260831T070000")
					put(CalendarContract.Events.EXRULE, "FREQ=WEEKLY;BYDAY=SU;COUNT=1")
					put(CalendarContract.Events.EXDATE, "UTC;20260829T070000")
				},
				null,
				null,
			),
		)
		val originalStart = start + 24 * 60 * 60 * 1_000
		val movedStart = originalStart + 6 * 60 * 60 * 1_000
		context.contentResolver.insert(
			CalendarContract.Events.CONTENT_URI,
			ContentValues().apply {
				put(CalendarContract.Events.CALENDAR_ID, calendarId)
				put(CalendarContract.Events.TITLE, "Moved provider instance")
				put(CalendarContract.Events.DTSTART, movedStart)
				put(CalendarContract.Events.DTEND, movedStart + 60 * 60 * 1_000)
				put(CalendarContract.Events.EVENT_TIMEZONE, "Europe/Athens")
				put(CalendarContract.Events.ORIGINAL_ID, masterId)
				put(CalendarContract.Events.ORIGINAL_INSTANCE_TIME, originalStart)
				put(CalendarContract.Events.ORIGINAL_ALL_DAY, 0)
				put(CalendarContract.Events.STATUS, CalendarContract.Events.STATUS_CONFIRMED)
			},
		) ?: error("Could not create recurring provider exception")
		val cancelledStart = start + 2 * 24 * 60 * 60 * 1_000
		context.contentResolver.insert(
			CalendarContract.Events.CONTENT_URI,
			ContentValues().apply {
				put(CalendarContract.Events.CALENDAR_ID, calendarId)
				put(CalendarContract.Events.TITLE, "Cancelled provider instance")
				put(CalendarContract.Events.DTSTART, cancelledStart)
				put(CalendarContract.Events.DTEND, cancelledStart + 60 * 60 * 1_000)
				put(CalendarContract.Events.EVENT_TIMEZONE, "Europe/Athens")
				put(CalendarContract.Events.ORIGINAL_ID, masterId)
				put(CalendarContract.Events.ORIGINAL_INSTANCE_TIME, cancelledStart)
				put(CalendarContract.Events.ORIGINAL_ALL_DAY, 0)
				put(CalendarContract.Events.STATUS, CalendarContract.Events.STATUS_CANCELED)
			},
		) ?: error("Could not create cancelled provider exception")

		MirrorDb(context).use { db ->
			val report = PhoneCalendarEvents(context, db).scanSelectedCalendars()
			assertEquals(PhoneCalendarSyncReport(observed = 3, queuedUpserts = 3), report)
			val providerEvents =
				db.pendingOutbox()
					.filter { it.op == "phone.calendar.event.upsert" }
					.map { Json.parseToJsonElement(it.payload).jsonObject.getValue("event").jsonObject }
			val master = providerEvents.single { it.getValue("provider_event_id").jsonPrimitive.content == masterId.toString() }
			assertEquals("FREQ=DAILY;COUNT=3", master.getValue("rrule").jsonPrimitive.content)
			assertEquals("UTC;20260831T070000", master.getValue("rdate").jsonPrimitive.content)
			assertEquals("FREQ=WEEKLY;BYDAY=SU;COUNT=1", master.getValue("exrule").jsonPrimitive.content)
			assertEquals("UTC;20260829T070000", master.getValue("exdate").jsonPrimitive.content)
			val exception = providerEvents.single { it.getValue("title").jsonPrimitive.content == "Moved provider instance" }
			assertEquals(masterId.toString(), exception.getValue("original_id").jsonPrimitive.content)
			assertEquals(originalStart, exception.getValue("original_instance_time").jsonPrimitive.content.toLong())
			val cancelled = providerEvents.single { it.getValue("title").jsonPrimitive.content == "Cancelled provider instance" }
			assertEquals(CalendarContract.Events.STATUS_CANCELED, cancelled.getValue("status").jsonPrimitive.content.toInt())
			assertEquals(cancelledStart, cancelled.getValue("original_instance_time").jsonPrimitive.content.toLong())
		}
	}

	@Test
	fun unresolvedDeviceChangesBlockStaleCoreWritesUntilThePhoneChangeReachesCore() {
		val eventId = createProviderEvent("Changed on phone")
		MirrorDb(context).use { db ->
			val events = PhoneCalendarEvents(context, db)
			assertEquals(PhoneCalendarSyncReport(observed = 1, queuedUpserts = 1), events.scanSelectedCalendars())
			val providerEventId = eventId.toString()
			db.replaceRows(
				"calendarLinks",
				mapOf(
					"calendarLinks:stale-link" to
						link("stale-link", "pending_update", providerEventId, desiredEvent(providerEventId, "Stale Core title")).toString(),
				),
			)

			assertEquals(PhoneCalendarSyncReport(observed = 1), events.reconcileSelectedCalendars())
			assertEquals("Changed on phone", providerEventTitle(providerEventId))
			assertTrue(db.pendingOutbox().none { it.op == "phone.calendar.write.result" })
		}
	}

	@Test
	fun linkedCreatesUpdatesAndDeletesAreAtomicIdempotentAndReportedDurably() {
		MirrorDb(context).use { db ->
			val events = PhoneCalendarEvents(context, db)
			val linkId = "link-provider-test"
			val create = desiredEvent("pending", "Created by Clara")
			db.replaceRows("calendarLinks", mapOf("calendarLinks:$linkId" to link(linkId, "pending_create", null, create).toString()))

			assertEquals(PhoneCalendarSyncReport(appliedWrites = 1), events.applyPendingLinks())
			assertEquals(PhoneCalendarSyncReport(), events.applyPendingLinks())
			assertEquals(PhoneCalendarSyncReport(observed = 1), events.scanSelectedCalendars())
			val createResult = writeResults(db).single()
			assertTrue(createResult.getValue("success").jsonPrimitive.content.toBoolean())
			val saved = createResult.getValue("event").jsonObject
			val providerEventId = saved.getValue("provider_event_id").jsonPrimitive.content
			assertEquals(1, countMarkedEvents(linkId))
			assertEquals(1, countRows(CalendarContract.Attendees.CONTENT_URI, providerEventId))
			assertEquals(1, countRows(CalendarContract.Reminders.CONTENT_URI, providerEventId))

			val update = JsonObject(saved.toMutableMap().apply { put("title", JsonPrimitive("Updated by Clara")) })
			db.replaceRows("calendarLinks", mapOf("calendarLinks:$linkId" to link(linkId, "pending_update", providerEventId, update).toString()))
			assertEquals(PhoneCalendarSyncReport(appliedWrites = 1), events.applyPendingLinks())
			assertEquals("Updated by Clara", providerEventTitle(providerEventId))
			assertEquals(1, countMarkedEvents(linkId))
			assertEquals(1, countRows(CalendarContract.Attendees.CONTENT_URI, providerEventId))
			assertEquals(1, countRows(CalendarContract.Reminders.CONTENT_URI, providerEventId))

			secondCalendarId = createCalendar("Clara move target")
			context.getSharedPreferences(CALENDAR_PREFERENCES, Context.MODE_PRIVATE).edit()
				.putStringSet("selected_provider_ids", setOf(calendarId.toString(), secondCalendarId.toString()))
				.commit()
			db.replaceRows(
				"calendarLinks",
				mapOf(
					"calendarLinks:$linkId" to
						link(linkId, "pending_update", providerEventId, update, secondCalendarId.toString(), calendarId.toString()).toString(),
				),
			)
			assertEquals(PhoneCalendarSyncReport(appliedWrites = 1), events.applyPendingLinks())
			assertEquals(secondCalendarId, providerEventCalendar(providerEventId))

			db.replaceRows(
				"calendarLinks",
				mapOf("calendarLinks:$linkId" to link(linkId, "pending_delete", providerEventId, null, secondCalendarId.toString(), secondCalendarId.toString()).toString()),
			)
			assertEquals(PhoneCalendarSyncReport(appliedWrites = 1), events.applyPendingLinks())
			assertEquals(PhoneCalendarSyncReport(), events.scanSelectedCalendars())
			assertEquals(0, countMarkedEvents(linkId))
			assertEquals(4, writeResults(db).size)
		}
	}

	private fun createCalendar(displayName: String = "Clara provider test"): Long {
		val values =
			ContentValues().apply {
				put(CalendarContract.Calendars.ACCOUNT_NAME, TEST_ACCOUNT)
				put(CalendarContract.Calendars.ACCOUNT_TYPE, CalendarContract.ACCOUNT_TYPE_LOCAL)
				put(CalendarContract.Calendars.NAME, displayName)
				put(CalendarContract.Calendars.CALENDAR_DISPLAY_NAME, displayName)
				put(CalendarContract.Calendars.CALENDAR_COLOR, 0xffcc0000.toInt())
				put(CalendarContract.Calendars.CALENDAR_ACCESS_LEVEL, CalendarContract.Calendars.CAL_ACCESS_OWNER)
				put(CalendarContract.Calendars.OWNER_ACCOUNT, TEST_ACCOUNT)
				put(CalendarContract.Calendars.VISIBLE, 1)
				put(CalendarContract.Calendars.SYNC_EVENTS, 1)
				put(CalendarContract.Calendars.CALENDAR_TIME_ZONE, "Europe/Athens")
			}
		return context.contentResolver.insert(syncAdapterUri(CalendarContract.Calendars.CONTENT_URI), values)?.lastPathSegment?.toLongOrNull()
			?: error("Could not create test calendar")
	}

	private fun createProviderEvent(title: String): Long =
		context.contentResolver.insert(
			CalendarContract.Events.CONTENT_URI,
			ContentValues().apply {
				put(CalendarContract.Events.CALENDAR_ID, calendarId)
				put(CalendarContract.Events.TITLE, title)
				put(CalendarContract.Events.DESCRIPTION, "Provider notes")
				put(CalendarContract.Events.DTSTART, 1_787_600_000_000L)
				put(CalendarContract.Events.DTEND, 1_787_603_600_000L)
				put(CalendarContract.Events.EVENT_TIMEZONE, "Europe/Athens")
				put(CalendarContract.Events.AVAILABILITY, CalendarContract.Events.AVAILABILITY_BUSY)
				put(CalendarContract.Events.STATUS, CalendarContract.Events.STATUS_CONFIRMED)
			},
		)?.lastPathSegment?.toLongOrNull() ?: error("Could not create provider event")

	private fun createAttendee(eventId: Long, email: String) {
		assertNotNull(
			context.contentResolver.insert(
				CalendarContract.Attendees.CONTENT_URI,
				ContentValues().apply {
					put(CalendarContract.Attendees.EVENT_ID, eventId)
					put(CalendarContract.Attendees.ATTENDEE_EMAIL, email)
					put(CalendarContract.Attendees.ATTENDEE_STATUS, CalendarContract.Attendees.ATTENDEE_STATUS_ACCEPTED)
					put(CalendarContract.Attendees.ATTENDEE_RELATIONSHIP, CalendarContract.Attendees.RELATIONSHIP_ATTENDEE)
					put(CalendarContract.Attendees.ATTENDEE_TYPE, CalendarContract.Attendees.TYPE_REQUIRED)
				},
			),
		)
	}

	private fun createReminder(eventId: Long, minutes: Int) {
		assertNotNull(
			context.contentResolver.insert(
				CalendarContract.Reminders.CONTENT_URI,
				ContentValues().apply {
					put(CalendarContract.Reminders.EVENT_ID, eventId)
					put(CalendarContract.Reminders.MINUTES, minutes)
					put(CalendarContract.Reminders.METHOD, CalendarContract.Reminders.METHOD_ALERT)
				},
			),
		)
	}

	private fun desiredEvent(providerEventId: String, title: String): JsonObject =
		phoneCalendarEventPayload(
			ProviderCalendarEventRow(
				providerEventId, title, "Notes", "Office", false, 1_787_600_000_000L, 1_787_603_600_000L,
				null, "Europe/Athens", "Europe/Athens", null, null, null, null,
				CalendarContract.Events.AVAILABILITY_BUSY, 0, CalendarContract.Events.STATUS_CONFIRMED, null,
				false, true, true, null, null, null, null, null, null, null,
			),
			attendees =
				listOf(
					ProviderAttendee(
						"User-1", "user-1@example.invalid", CalendarContract.Attendees.ATTENDEE_STATUS_ACCEPTED,
						CalendarContract.Attendees.RELATIONSHIP_ATTENDEE, CalendarContract.Attendees.TYPE_REQUIRED, null, null,
					),
				),
			reminders = listOf(ProviderReminder(15, CalendarContract.Reminders.METHOD_ALERT)),
		)

	private fun phoneEventForQueue(providerEventId: String): JsonObject =
		phoneCalendarEventPayload(
			ProviderCalendarEventRow(
				providerEventId, "Queued", null, null, false, 1_787_600_000_000L, 1_787_603_600_000L,
				null, "Europe/Athens", "Europe/Athens", null, null, null, null,
				CalendarContract.Events.AVAILABILITY_BUSY, 0, CalendarContract.Events.STATUS_CONFIRMED, null,
				false, true, true, null, null, null, null, null, null, null,
			),
			emptyList(),
			emptyList(),
		)

	private fun link(
		linkId: String,
		state: String,
		providerEventId: String?,
		desired: JsonObject?,
		providerCalendarId: String = calendarId.toString(),
		androidCalendarId: String? = providerEventId?.let { calendarId.toString() },
	): JsonObject =
		buildJsonObject {
			put("id", linkId)
			put("provider_calendar_id", providerCalendarId)
			put("android_calendar_id", androidCalendarId?.let(::JsonPrimitive) ?: JsonNull)
			put("provider_event_id", providerEventId?.let(::JsonPrimitive) ?: JsonNull)
			put("ownership", "linked")
			put("state", state)
			put("blocked_reason", JsonNull)
			put("desired_event", desired ?: JsonNull)
		}

	private fun writeResults(db: MirrorDb): List<JsonObject> =
		db.pendingOutbox().filter { it.op == "phone.calendar.write.result" }.map { Json.parseToJsonElement(it.payload).jsonObject }

	private fun countMarkedEvents(linkId: String): Int =
		context.contentResolver.query(
			CalendarContract.Events.CONTENT_URI,
			arrayOf(CalendarContract.Events._ID),
			"${CalendarContract.Events.CUSTOM_APP_PACKAGE} = ? AND ${CalendarContract.Events.CUSTOM_APP_URI} = ?",
			arrayOf(context.packageName, "clara://calendar/link/$linkId"),
			null,
		)?.use { it.count } ?: 0

	private fun countRows(uri: Uri, providerEventId: String): Int =
		context.contentResolver.query(uri, arrayOf("event_id"), "event_id = ?", arrayOf(providerEventId), null)?.use { it.count } ?: 0

	private fun providerEventTitle(providerEventId: String): String? =
		context.contentResolver.query(
			ContentUris.withAppendedId(CalendarContract.Events.CONTENT_URI, providerEventId.toLong()),
			arrayOf(CalendarContract.Events.TITLE),
			null,
			null,
			null,
		)?.use { cursor -> if (cursor.moveToFirst()) cursor.getString(0) else null }

	private fun providerEventCalendar(providerEventId: String): Long? =
		context.contentResolver.query(
			ContentUris.withAppendedId(CalendarContract.Events.CONTENT_URI, providerEventId.toLong()),
			arrayOf(CalendarContract.Events.CALENDAR_ID),
			null,
			null,
			null,
		)?.use { cursor -> if (cursor.moveToFirst()) cursor.getLong(0) else null }

	private fun syncAdapterUri(uri: Uri): Uri =
		uri.buildUpon()
			.appendQueryParameter(CalendarContract.CALLER_IS_SYNCADAPTER, "true")
			.appendQueryParameter(CalendarContract.Calendars.ACCOUNT_NAME, TEST_ACCOUNT)
			.appendQueryParameter(CalendarContract.Calendars.ACCOUNT_TYPE, CalendarContract.ACCOUNT_TYPE_LOCAL)
			.build()

	private companion object {
		const val CALENDAR_PREFERENCES = "phone_calendar_access"
		const val TEST_ACCOUNT = "clara-calendar-provider-test"
	}
}
