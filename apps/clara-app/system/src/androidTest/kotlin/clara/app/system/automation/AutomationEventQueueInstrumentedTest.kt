package clara.app.system.automation

import android.content.Context
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import clara.app.system.security.SensitivePayloadCodec
import clara.app.system.sync.MirrorDb
import clara.app.system.sync.payloadObject
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class AutomationEventQueueInstrumentedTest {
	private lateinit var context: Context

	@Before
	fun reset() {
		context = ApplicationProvider.getApplicationContext()
		context.deleteDatabase(MirrorDb.NAME)
		SensitivePayloadCodec.clear(context)
	}

	@After
	fun clean() {
		context.deleteDatabase(MirrorDb.NAME)
		SensitivePayloadCodec.clear(context)
	}

	@Test
	fun eventsRemainEncryptedAcrossProcessDeathAndFlushInBoundedBatches() {
		MirrorDb(context).use { db ->
			for (index in 1..101) {
				assertTrue(db.enqueueAutomationEvent(event(index, privateText = "private-$index"), now = 20_000))
			}
			assertEquals(MirrorDb.AutomationEventQueueStats(queued = 101, batched = 0), db.automationEventQueueStats())
			val raw =
				db.readableDatabase.rawQuery("SELECT payload FROM automation_event_queue ORDER BY event_id LIMIT 1", null).use {
					it.moveToFirst()
					it.getString(0)
				}
			assertTrue(SensitivePayloadCodec.isEncoded(raw))
			assertFalse(raw.contains("private-1"))
		}

		MirrorDb(context).use { reopened ->
			assertEquals(2, reopened.flushAutomationEventBatches(now = 20_001))
			val batches = reopened.outboxForOperations(setOf("automation.event.batch"))
			assertEquals(listOf(100, 1), batches.map { it.payloadObject()["events"]!!.jsonArray.size })
			assertEquals(MirrorDb.AutomationEventQueueStats(queued = 0, batched = 101), reopened.automationEventQueueStats())
			val first = batches.first().payloadObject()
			assertEquals(1, first["schema_version"]?.jsonPrimitive?.content?.toInt())
			assertEquals("private-1", first["events"]!!.jsonArray.first().jsonObject["payload"]!!.jsonObject["text"]?.jsonPrimitive?.content)
		}
	}

	@Test
	fun acknowledgementDeletesExactlyTheAcceptedBatchAndReplayRecoveryKeepsStableIds() {
		MirrorDb(context).use { db ->
			for (index in 1..101) assertTrue(db.enqueueAutomationEvent(event(index), now = 20_000))
			assertEquals(2, db.flushAutomationEventBatches(now = 20_001))
			val batches = db.outboxForOperations(setOf("automation.event.batch"))
			db.completeOutboxAcknowledgement("automation.event.batch", batches.first().idemKey)
			assertEquals(MirrorDb.AutomationEventQueueStats(queued = 0, batched = 1), db.automationEventQueueStats())

			// Simulate Core accepting the second write followed by process death before
			// Android persisted its operation-specific acknowledgement callback.
			db.outboxAcked(batches.last().idemKey)
			assertEquals(1, db.flushAutomationEventBatches(now = 20_002))
			val replay = db.outboxForOperations(setOf("automation.event.batch")).single()
			assertEquals(eventId(101), replay.payloadObject()["events"]!!.jsonArray.single().jsonObject["id"]?.jsonPrimitive?.content)
			db.completeOutboxAcknowledgement("automation.event.batch", replay.idemKey)
			assertEquals(MirrorDb.AutomationEventQueueStats(), db.automationEventQueueStats())
		}
	}

	@Test
	fun stableIdsSuppressIdenticalDuplicatesAndRejectConflictingContent() {
		MirrorDb(context).use { db ->
			assertTrue(db.enqueueAutomationEvent(event(1), now = 20_000))
			assertFalse(db.enqueueAutomationEvent(event(1), now = 20_001))
			assertThrows(IllegalArgumentException::class.java) {
				db.enqueueAutomationEvent(event(1, privateText = "changed"), now = 20_002)
			}
			assertEquals(MirrorDb.AutomationEventQueueStats(queued = 1, batched = 0), db.automationEventQueueStats())
		}
	}

	@Test
	fun expiredUnsentEventsArePrunedBeforeUpload() {
		MirrorDb(context).use { db ->
			assertTrue(db.enqueueAutomationEvent(event(1, occurredAt = 1_000, retentionDays = 1), now = 1_001))
			assertTrue(db.enqueueAutomationEvent(event(2, occurredAt = 100_000, retentionDays = 30), now = 100_001))
			assertEquals(1, db.flushAutomationEventBatches(now = 86_401_001))
			val events = db.outboxForOperations(setOf("automation.event.batch")).single().payloadObject()["events"]!!.jsonArray
			assertEquals(listOf(eventId(2)), events.map { it.jsonObject["id"]!!.jsonPrimitive.content })
		}
	}

	@Test
	fun sourceStateSuppressesSamplesAndEmitsOnlyRealTransitions() {
		MirrorDb(context).use { db ->
			val disconnected = event(1).copy(kind = PhoneAutomationEventKind.CHARGING, payload = buildJsonObject { put("state", "disconnected") })
			val connected = event(2).copy(kind = PhoneAutomationEventKind.CHARGING, payload = buildJsonObject { put("state", "connected") })
			assertEquals(
				MirrorDb.AutomationSourceChange.BASELINED,
				db.enqueueAutomationSourceChange("charging", PhoneAutomationEventKind.CHARGING, "disconnected", null, disconnected, expiresAt = 100_000, now = 10_000),
			)
			assertEquals(
				MirrorDb.AutomationSourceChange.UNCHANGED,
				db.enqueueAutomationSourceChange("charging", PhoneAutomationEventKind.CHARGING, "disconnected", null, disconnected, expiresAt = 100_000, now = 10_001),
			)
			assertEquals(
				MirrorDb.AutomationSourceChange.EMITTED,
				db.enqueueAutomationSourceChange("charging", PhoneAutomationEventKind.CHARGING, "connected", null, connected, expiresAt = 100_000, now = 10_002),
			)
			assertEquals(MirrorDb.AutomationEventQueueStats(queued = 1), db.automationEventQueueStats())

			val healthCreated = event(3).copy(kind = PhoneAutomationEventKind.HEALTH, payload = buildJsonObject { put("event", "created") })
			val healthUpdated = event(4).copy(kind = PhoneAutomationEventKind.HEALTH, payload = buildJsonObject { put("event", "updated") })
			assertEquals(
				MirrorDb.AutomationSourceChange.EMITTED,
				db.enqueueAutomationSourceChange("health:record-1", PhoneAutomationEventKind.HEALTH, "v1", healthCreated, healthUpdated, expiresAt = 100_000, now = 10_003),
			)
			assertEquals(
				MirrorDb.AutomationSourceChange.EMITTED,
				db.enqueueAutomationSourceChange("health:record-1", PhoneAutomationEventKind.HEALTH, "v2", healthCreated, healthUpdated, expiresAt = 100_000, now = 10_004),
			)
			assertEquals(MirrorDb.AutomationEventQueueStats(queued = 3), db.automationEventQueueStats())
		}
	}

	@Test
	fun categoryDeletionRebuildsMixedBatchesWithoutLosingOtherEvents() {
		MirrorDb(context).use { db ->
			val notification = event(1)
			val health = event(2).copy(kind = PhoneAutomationEventKind.HEALTH, payload = buildJsonObject { put("event", "created"); put("recordType", "steps") })
			assertTrue(db.enqueueAutomationEvent(notification, now = 20_000))
			assertTrue(db.enqueueAutomationEvent(health, now = 20_000))
			db.enqueueAutomationSourceChange(
				"notification:source",
				PhoneAutomationEventKind.NOTIFICATION,
				"one",
				null,
				null,
				expiresAt = 100_000,
				now = 20_000,
			)
			db.enqueueAutomationSourceChange(
				"health:source",
				PhoneAutomationEventKind.HEALTH,
				"one",
				null,
				null,
				expiresAt = 100_000,
				now = 20_000,
			)
			assertEquals(1, db.flushAutomationEventBatches(now = 20_001))

			db.clearPhoneNotificationHistory()
			assertTrue(db.outboxForOperations(setOf("automation.event.batch")).isEmpty())
			assertEquals(MirrorDb.AutomationEventQueueStats(queued = 1), db.automationEventQueueStats())
			assertEquals(1, db.flushAutomationEventBatches(now = 20_002))
			val remaining = db.outboxForOperations(setOf("automation.event.batch")).single().payloadObject()["events"]!!.jsonArray.single().jsonObject
			assertEquals("health", remaining["kind"]?.jsonPrimitive?.content)
			val sourceKinds =
				db.readableDatabase.rawQuery("SELECT kind FROM automation_event_source_state ORDER BY kind", null).use { cursor ->
					buildList { while (cursor.moveToNext()) add(cursor.getString(0)) }
				}
			assertEquals(listOf("health"), sourceKinds)
		}
	}

	@Test
	fun healthTypeDeletionRetainsEventsAndSourceStateForOtherTypes() {
		MirrorDb(context).use { db ->
			val steps = event(1).copy(
				kind = PhoneAutomationEventKind.HEALTH,
				payload = buildJsonObject { put("event", "created"); put("recordType", "steps") },
				subject = "steps",
			)
			val weight = event(2).copy(
				kind = PhoneAutomationEventKind.HEALTH,
				payload = buildJsonObject { put("event", "created"); put("recordType", "weight") },
				subject = "weight",
			)
			db.enqueueAutomationEvent(steps, now = 20_000)
			db.enqueueAutomationEvent(weight, now = 20_000)
			db.enqueueAutomationSourceChange(
				"health:steps:one",
				PhoneAutomationEventKind.HEALTH,
				"one",
				null,
				null,
				expiresAt = 100_000,
				now = 20_000,
				sourceSubject = "steps",
			)
			db.enqueueAutomationSourceChange(
				"health:weight:one",
				PhoneAutomationEventKind.HEALTH,
				"one",
				null,
				null,
				expiresAt = 100_000,
				now = 20_000,
				sourceSubject = "weight",
			)
			db.flushAutomationEventBatches(now = 20_001)
			assertTrue(
				db.enqueuePhoneHealthPurge(
					buildJsonObject {
						put("scope", "types")
						put("types", JsonArray(listOf(JsonPrimitive("steps"))))
					},
					"health-purge-steps",
					now = 20_002,
				),
			)
			assertEquals(MirrorDb.AutomationEventQueueStats(queued = 1), db.automationEventQueueStats())
			db.flushAutomationEventBatches(now = 20_003)
			val remaining = db.outboxForOperations(setOf("automation.event.batch")).single().payloadObject()["events"]!!.jsonArray.single().jsonObject
			assertEquals("weight", remaining["payload"]!!.jsonObject["recordType"]?.jsonPrimitive?.content)
			val subjects =
				db.readableDatabase.rawQuery("SELECT subject FROM automation_event_source_state", null).use { cursor ->
					buildList { while (cursor.moveToNext()) add(cursor.getString(0)) }
				}
			assertEquals(listOf("weight"), subjects)
		}
	}

	private fun event(
		index: Int,
		privateText: String = "payload-$index",
		occurredAt: Long = 10_000L + index,
		retentionDays: Int = 30,
	): PhoneAutomationEvent =
		PhoneAutomationEvent(
			id = eventId(index),
			kind = PhoneAutomationEventKind.NOTIFICATION,
			occurredAt = occurredAt,
			observedAt = occurredAt + 1,
			payload = buildJsonObject {
				put("event", "posted")
				put("packageName", "org.example.chat")
				put("text", privateText)
			},
			lineageRuleIds = if (index == 1) listOf("81000000-0000-4000-8000-000000000001") else emptyList(),
			retentionDays = retentionDays,
		)

	private fun eventId(index: Int): String = "71000000-0000-4000-8000-${index.toString().padStart(12, '0')}"
}
