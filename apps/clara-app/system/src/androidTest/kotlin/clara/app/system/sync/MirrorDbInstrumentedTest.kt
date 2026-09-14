package clara.app.system.sync

import android.content.ContentValues
import android.content.Context
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import clara.app.system.security.SensitivePayloadCodec
import clara.app.system.data.ConflictAmendResult
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

@RunWith(AndroidJUnit4::class)
class MirrorDbInstrumentedTest {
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
	fun wrappersShareOneConnectionPoolUntilTheLastLeaseCloses() {
		val first = MirrorDb(context)
		val second = MirrorDb(context)
		try {
			assertSame(first.writableDatabase, second.writableDatabase)
			first.close()
			second.saveDraft("shared-pool", "still open")
			assertEquals("still open", second.loadDraft("shared-pool"))
		} finally {
			first.close()
			second.close()
		}

		MirrorDb(context).use { reopened -> assertEquals("still open", reopened.loadDraft("shared-pool")) }
	}

	@Test
	fun stateSnapshotsReplaceAtomicallyAndDraftsSurviveReopen() {
		val rpcParams = buildJsonObject { put("limit", 25) }
		val rpcResult = buildJsonObject { put("status", "healthy") }
		MirrorDb(context).use { db ->
			db.replaceRows("todos", mapOf("todos:1" to "{\"id\":1}", "todos:2" to "{\"id\":2}"))
			db.replaceRows("todos", mapOf("todos:2" to "{\"id\":2,\"done\":true}"))
			db.saveDraft("chat:s1", "unfinished")
			db.cacheRpc("health.get", rpcParams, rpcResult)
			assertEquals(setOf("todos:2"), db.rows("todos").keys)
		}
		MirrorDb(context).use { reopened ->
			assertEquals("unfinished", reopened.loadDraft("chat:s1"))
			assertEquals(rpcResult.toString(), reopened.cachedRpc("health.get", rpcParams))
			assertEquals(true, reopened.readableDatabase.isWriteAheadLoggingEnabled)
		}
	}

	@Test
	fun cachedConversationLoadsOnlyItsOwnCanonicalMessagesInOrder() {
		MirrorDb(context).use { db ->
			db.upsertRows(
				"messages",
				linkedMapOf(
					"messages:4" to """{"id":4,"session_id":"other","role":"user","content":"Private other chat","created_at":4}""",
					"messages:3" to """{"id":3,"session_id":"selected","role":"assistant","content":"Second","created_at":3}""",
					"messages:1" to """{"id":1,"session_id":"selected","role":"user","content":"First","created_at":1}""",
				),
			)

			val selected = db.messageRows("selected")

			assertEquals(listOf("messages:1", "messages:3"), selected.keys.toList())
			assertFalse(selected.values.any { it.contains("Private other chat") })
			assertEquals(3L, db.latestMessageId("selected"))
			assertNull(db.latestMessageId("missing"))
		}
	}

	@Test
	fun downloadedConversationPagesBecomeVisibleImmediatelyAndResumeAfterProcessDeath() {
		MirrorDb(context).use { db ->
			db.applyChatHistoryPage(
				"selected",
				linkedMapOf(
					"messages:5" to """{"id":5,"session_id":"selected","role":"assistant","content":"Newest","created_at":5}""",
					"messages:4" to """{"id":4,"session_id":"selected","role":"user","content":"Question","created_at":4}""",
				),
				nextBeforeId = 4,
			)
			assertEquals(listOf("messages:4", "messages:5"), db.messageRows("selected").keys.toList())
			assertEquals(ChatHistoryCacheState(started = true, complete = false, nextBeforeId = 4), db.chatHistoryCacheState("selected"))
		}

		MirrorDb(context).use { reopened ->
			assertEquals(ChatHistoryCacheState(started = true, complete = false, nextBeforeId = 4), reopened.chatHistoryCacheState("selected"))
			reopened.applyChatHistoryPage(
				"selected",
				mapOf(
					"messages:1" to """{"id":1,"session_id":"selected","role":"user","content":"Oldest","created_at":1}""",
				),
				nextBeforeId = null,
			)
			assertEquals(listOf("messages:1", "messages:4", "messages:5"), reopened.messageRows("selected").keys.toList())
			assertEquals(ChatHistoryCacheState(started = true, complete = true, nextBeforeId = null), reopened.chatHistoryCacheState("selected"))
		}
	}

	@Test
	fun upgradingAnInstalledAppPreservesItsCachedConversations() {
		MirrorDb(context).use { current ->
			current.upsertRows(
				"messages",
				mapOf(
					"messages:7" to """{"id":7,"session_id":"cached","role":"user","content":"Still here","created_at":7}""",
				),
			)
			current.writableDatabase.execSQL("DROP TABLE message_index")
			current.writableDatabase.version = 25
		}

		MirrorDb(context).use { upgraded ->
			assertEquals(setOf("messages:7"), upgraded.messageRows("cached").keys)
			assertTrue(upgraded.messageRows("cached").values.single().contains("Still here"))
			assertFalse(upgraded.chatHistoryCacheState("cached").complete)
		}
	}

	@Test
	fun upgradingAFullPhoneCacheKeepsLargeChatsUsableAcrossRepeatedAppLaunches() {
		val message = "A".repeat(3 * 1_024 * 1_024)
		val payload =
			buildJsonObject {
				put("id", 88)
				put("session_id", "large-cached-chat")
				put("role", "assistant")
				put("content", message)
				put("created_at", 88)
			}.toString()
		MirrorDb(context).use { installed ->
			installed.upsertRows("messages", mapOf("messages:88" to payload))
			installed.writableDatabase.update(
				"mirror",
				ContentValues().apply { put("payload", payload) },
				"entity = 'messages' AND rowkey = 'messages:88'",
				null,
			)
			installed.writableDatabase.delete("message_index", null, null)
			installed.writableDatabase.execSQL("DROP TABLE maintenance_state")
			installed.writableDatabase.version = 27
		}

		repeat(3) {
			MirrorDb(context).use { launched ->
				val restored = launched.messageRows("large-cached-chat").values.single()
				assertEquals(message.length, Json.parseToJsonElement(restored).jsonObject["content"]!!.jsonPrimitive.content.length)
			}
		}
	}

	@Test
	fun aLargeCachedCollectionLoadsCompletelyWithoutCrashingTheApp() {
		val expected =
			(1..160).associate { id ->
				"todos:$id" to
					buildJsonObject {
						put("id", id)
						put("title", "Cached todo $id")
						put("description", "D".repeat(12 * 1_024))
					}.toString()
			}

		MirrorDb(context).use { db -> db.replaceRows("todos", expected) }

		MirrorDb(context).use { reopened ->
			val visible = reopened.rows("todos")
			assertEquals(expected.keys, visible.keys)
			assertTrue(visible.getValue("todos:160").contains("Cached todo 160"))
		}
	}

	@Test
	fun concurrentWritersWaitForTheActiveLocalTransaction() {
		val first = MirrorDb(context)
		val second = MirrorDb(context)
		val executor = Executors.newSingleThreadExecutor()
		try {
			first.writableDatabase
			second.writableDatabase
			val writerStarted = CountDownLatch(1)
			val database = first.writableDatabase
			database.beginTransaction()
			val future =
				try {
					database.execSQL(
						"INSERT OR REPLACE INTO sync_state(entity, kind, cursor_id, cursor_del, cursor_upd) VALUES ('writer-lock', 'log', 0, 0, 0)",
					)
					val queued =
						executor.submit<Boolean> {
							writerStarted.countDown()
							second.enqueueOutbox(
								"todo.create",
								buildJsonObject { put("title", "Wait for the writer") },
								"concurrent-writer",
							)
						}
					assertTrue(writerStarted.await(1, TimeUnit.SECONDS))
					Thread.sleep(250)
					assertFalse("The second writer did not wait for the active transaction", queued.isDone)
					database.setTransactionSuccessful()
					queued
				} finally {
					database.endTransaction()
				}
			assertTrue(future.get(3, TimeUnit.SECONDS))
			assertNotNull(second.outboxItem("concurrent-writer"))
		} finally {
			executor.shutdownNow()
			second.close()
			first.close()
		}
	}

	@Test
	fun sensitiveDraftsAreEncryptedAndCanCommitWithTheirMutation() {
		MirrorDb(context).use { db ->
			assertTrue(db.replaceSensitiveDrafts(mapOf("settings:mcp" to "Bearer private-secret")))
			assertEquals("Bearer private-secret", db.loadSensitiveDraft("settings:mcp"))
			val stored =
				db.readableDatabase.rawQuery("SELECT key, payload FROM drafts", null).use { cursor ->
					assertTrue(cursor.moveToFirst())
					cursor.getString(0) to cursor.getString(1)
				}
			assertFalse(stored.first.contains("settings:mcp"))
			assertTrue(SensitivePayloadCodec.isEncoded(stored.second))
			assertFalse(stored.second.contains("private-secret"))
			assertTrue(
				db.enqueueOutboxAndReplaceSensitiveDrafts(
					"settings.update",
					buildJsonObject { put("secret", "Bearer private-secret") },
					"settings-mcp-save",
					mapOf("settings:mcp" to null),
				),
			)
			assertEquals(null, db.loadSensitiveDraft("settings:mcp"))
			assertEquals("Bearer private-secret", db.outboxItem("settings-mcp-save")!!.payloadObject()["secret"]!!.jsonPrimitive.content)
		}

		MirrorDb(context).use { reopened ->
			assertEquals(null, reopened.loadSensitiveDraft("settings:mcp"))
			val raw =
				reopened.readableDatabase.rawQuery("SELECT payload FROM outbox WHERE idem_key = ?", arrayOf("settings-mcp-save")).use {
					assertTrue(it.moveToFirst())
					it.getString(0)
				}
			assertTrue(SensitivePayloadCodec.isEncoded(raw))
			assertFalse(raw.contains("private-secret"))
		}
	}

	@Test
	fun chatComposerMutationQueuesAndClearsItsDraftInOneTransaction() {
		val keys = setOf("chat:session", "chat-images:session", "chat-contexts:session", "chat-skill:session")
		val relatedKey = "assistant-session"
		MirrorDb(context).use { db ->
			keys.forEach { db.saveDraft(it, "retained") }
			db.saveDraft(relatedKey, "unsent assistant prompt")
			assertTrue(
				db.enqueueChatComposerMutation(
					"chat.send",
					buildJsonObject { put("content", "durable message") },
					"chat-atomic-success",
					keys.associateWith { null } + (relatedKey to "started assistant conversation"),
				),
			)
			assertTrue(keys.all { db.loadDraft(it) == null })
			assertEquals("started assistant conversation", db.loadDraft(relatedKey))
			assertEquals("durable message", db.outboxItem("chat-atomic-success")?.payloadObject()?.get("content")?.jsonPrimitive?.content)

			keys.forEach { db.saveDraft(it, "must survive") }
			db.saveDraft(relatedKey, "must survive too")
			assertTrue(db.enqueueOutbox("chat.send", buildJsonObject { put("content", "existing") }, "chat-duplicate"))
			assertFalse(
				db.enqueueChatComposerMutation(
					"chat.send",
					buildJsonObject { put("content", "must not replace") },
					"chat-duplicate",
					keys.associateWith { null } + (relatedKey to "must not replace"),
				),
			)
			assertTrue(keys.all { db.loadDraft(it) == "must survive" })
			assertEquals("must survive too", db.loadDraft(relatedKey))
			assertEquals("existing", db.outboxItem("chat-duplicate")?.payloadObject()?.get("content")?.jsonPrimitive?.content)
		}
	}

	@Test
	fun messageUpdateCursorSurvivesReopen() {
		MirrorDb(context).use { db ->
			db.setSyncState("messages", "log", cursorId = 42, cursorDel = 3, version = null, cursorUpd = 9)
		}

		MirrorDb(context).use { reopened ->
			val state = reopened.getSyncState("messages")
			assertEquals(42L, state?.cursorId)
			assertEquals(3L, state?.cursorDel)
			assertEquals(9L, state?.cursorUpd)
		}
	}

	@Test
	fun notificationDeliveryAndReminderSchedulesSurviveReopen() {
		MirrorDb(context).use { db ->
			db.markNotificationPosted(42, postedAt = 100)
			db.markNotificationAckQueued(42)
			db.setScheduledReminder("todo:8", 123_456)
			db.setSnoozedReminder("snooze:todo:8", 234_567, "{\"title\":\"Call\"}")
		}

		MirrorDb(context).use { reopened ->
			assertTrue(reopened.wasNotificationPosted(42))
			assertEquals(mapOf("todo:8" to 123_456L), reopened.scheduledReminders())
			assertEquals(234_567L to "{\"title\":\"Call\"}", reopened.snoozedReminders()["snooze:todo:8"])
			reopened.removeScheduledReminder("todo:8")
			reopened.removeSnoozedReminder("snooze:todo:8")
			assertTrue(reopened.scheduledReminders().isEmpty())
			assertTrue(reopened.snoozedReminders().isEmpty())
		}
	}

	@Test
	fun notificationAwarenessSourcesAndActiveRecordsSurviveReopen() {
		MirrorDb(context).use { db ->
			db.observePhoneNotificationSource("org.example.chat", "messages", "Chat", "Messages", "msg", 100)
			db.observePhoneNotificationSource("org.example.chat", "messages", "Chat", "Messages", "msg", 200)
			db.upsertPhoneNotificationRecord("record-1", "key-1", "org.example.chat", 90, "{\"text\":\"hello\"}", 200)
			db.upsertPhoneNotificationRecord("record-1", "key-1", "org.example.chat", 90, "{\"text\":\"updated\"}", 250)
		}

		MirrorDb(context).use { reopened ->
			val source = reopened.phoneNotificationSources().single()
			assertEquals("messages", source.channelId)
			assertEquals(2, source.observedCount)
			assertEquals(200, source.lastSeenAt)
			val record = reopened.phoneNotificationRecord("key-1", 90)
			assertEquals("record-1", record?.recordId)
			assertTrue(record?.active == true)
			assertEquals("record-1", reopened.activePhoneNotificationRecord("key-1")?.recordId)
			assertEquals("{\"text\":\"updated\"}", reopened.activePhoneNotificationRecord("key-1")?.payload)
			assertTrue(reopened.deactivatePhoneNotificationRecord("record-1", 300))
			assertFalse(reopened.deactivatePhoneNotificationRecord("record-1", 400))
			assertFalse(reopened.phoneNotificationRecord("key-1", 90)?.active == true)
			assertTrue(
				reopened.enqueueOutbox(
					"phone.notification.remove",
					buildJsonObject { put("id", "record-1") },
					"notification-remove-record-1",
				),
			)
			reopened.completeOutboxAcknowledgement("phone.notification.remove", "notification-remove-record-1")
			assertEquals(null, reopened.phoneNotificationRecord("key-1", 90))
		}
	}

	@Test
	fun notificationStatusDeletionAndFailedRetryAreCategoryScoped() {
		MirrorDb(context).use { db ->
			db.observePhoneNotificationSource("org.example.chat", "messages", "Chat", "Messages", "msg", 100)
			db.upsertPhoneNotificationRecord("active", "key-active", "org.example.chat", 90, "{\"text\":\"active\"}", 200)
			db.upsertPhoneNotificationRecord("removed", "key-removed", "org.example.chat", 91, "{\"text\":\"removed\"}", 250)
			assertTrue(db.deactivatePhoneNotificationRecord("removed", 300))
			assertTrue(db.enqueueOutbox("phone.notification.upsert", buildJsonObject { put("id", "active") }, "phone-pending"))
			assertTrue(db.enqueueOutbox("phone.notification.remove", buildJsonObject { put("id", "removed") }, "phone-failed"))
			db.outboxError("phone-failed", "rejected", retryable = false)
			assertTrue(db.enqueueOutbox("todo.create", buildJsonObject { put("title", "Keep") }, "todo-pending"))

			assertEquals(
				MirrorDb.PhoneNotificationStats(retained = 2, active = 1, pending = 1, failed = 1, lastCollectedAt = 300),
				db.phoneNotificationStats(),
			)
			assertEquals(1, db.retryFailedPhoneNotificationOutbox())
			assertEquals(2, db.phoneNotificationStats().pending)
			assertEquals(0, db.phoneNotificationStats().failed)

			db.clearPhoneNotificationHistory()
			assertEquals(MirrorDb.PhoneNotificationStats(), db.phoneNotificationStats())
			assertEquals(listOf("todo.create"), db.pendingOutbox(now = Long.MAX_VALUE).map { it.op })
			assertTrue(db.clearPhoneNotificationHistoryAndEnqueuePurge("purge-history"))
			assertEquals(listOf("todo.create", "phone.notification.purge"), db.pendingOutbox(now = Long.MAX_VALUE).map { it.op })
		}
	}

	@Test
	fun notificationContentIsKeystoreEncryptedAtRestAndTransparentToTheQueue() {
		val secret = "private message only Clara should decode"
		val payload = buildJsonObject { put("text", secret) }
		MirrorDb(context).use { db ->
			db.upsertPhoneNotificationRecord("record-secret", "key-secret", "org.example.chat", 90, payload.toString(), 200)
			assertTrue(db.enqueueOutbox("phone.notification.upsert", payload, "notification-secret-write"))
			val rawRecord =
				db.readableDatabase.rawQuery(
					"SELECT payload FROM phone_notification_records WHERE record_id = 'record-secret'",
					null,
				).use { cursor -> cursor.moveToFirst(); cursor.getString(0) }
			val rawOutbox =
				db.readableDatabase.rawQuery(
					"SELECT payload FROM outbox WHERE idem_key = 'notification-secret-write'",
					null,
				).use { cursor -> cursor.moveToFirst(); cursor.getString(0) }
			assertFalse(rawRecord.contains(secret))
			assertFalse(rawOutbox.contains(secret))
			assertTrue(SensitivePayloadCodec.isEncoded(rawRecord))
			assertTrue(SensitivePayloadCodec.isEncoded(rawOutbox))
			assertEquals(payload.toString(), db.activePhoneNotificationRecord("key-secret")?.payload)
			assertEquals(payload.toString(), db.pendingOutbox().single().payload)
		}

		MirrorDb(context).use { reopened ->
			assertEquals(payload.toString(), reopened.activePhoneNotificationRecord("key-secret")?.payload)
			assertEquals(payload.toString(), reopened.pendingOutbox().single().payload)
		}
	}

	@Test
	fun notificationRepliesAndMessageCallHandoffsAreEncryptedInTheMirror() {
		val reply = "private inline reply"
		val message = "private composed message"
		MirrorDb(context).use { db ->
			db.replaceRows("phoneCommands", mapOf("phoneCommands:1" to "{\"input_text\":\"$reply\"}"))
			db.replaceRows("deviceCommands", mapOf("deviceCommands:1" to "{\"body\":\"$message\"}"))
			val raw =
				db.readableDatabase.rawQuery(
					"SELECT payload FROM mirror WHERE entity IN ('phoneCommands', 'deviceCommands') ORDER BY entity",
					null,
				).use { cursor -> buildList { while (cursor.moveToNext()) add(cursor.getString(0)) } }
			assertTrue(raw.all(SensitivePayloadCodec::isEncoded))
			assertFalse(raw.joinToString().contains(reply))
			assertFalse(raw.joinToString().contains(message))
			assertTrue(db.rows("phoneCommands").values.single().contains(reply))
			assertTrue(db.rows("deviceCommands").values.single().contains(message))
		}

		MirrorDb(context).use { reopened ->
			assertTrue(reopened.rows("phoneCommands").values.single().contains(reply))
			assertTrue(reopened.rows("deviceCommands").values.single().contains(message))
		}
	}

	@Test
	fun automationRulesRunsAndQueuedWritesAreEncryptedAtRest() {
		val secret = "Arrive at private medical appointment"
		val rule = "{\"id\":\"rule-1\",\"name\":\"$secret\"}"
		val run = "{\"id\":\"run-1\",\"trigger_payload\":{\"title\":\"$secret\"}}"
		val mutation = buildJsonObject {
			put("id", "rule-1")
			put("name", secret)
			put("scope", "device")
		}
		MirrorDb(context).use { db ->
			db.replaceRows("automationRules", mapOf("automationRules:rule-1" to rule))
			db.replaceRows("automationRuns", mapOf("automationRuns:run-1" to run))
			assertTrue(db.enqueueOutbox("automation.rule.create", mutation, "automation-create-secret"))
			assertTrue(db.enqueueOutbox("automation.rule.update", mutation, "automation-update-secret"))
			db.outboxError("automation-update-secret", "automation_revision_conflict", retryable = false)
			assertTrue(db.enqueueOutbox("todo.create", buildJsonObject { put("title", "unrelated") }, "todo-unrelated"))

			val rawMirror =
				db.readableDatabase.rawQuery(
					"SELECT payload FROM mirror WHERE entity IN ('automationRules', 'automationRuns') ORDER BY entity",
					null,
				).use { cursor -> buildList { while (cursor.moveToNext()) add(cursor.getString(0)) } }
			val rawOutbox =
				db.readableDatabase.rawQuery(
					"SELECT payload FROM outbox WHERE idem_key = 'automation-create-secret'",
					null,
				).use { cursor -> cursor.moveToFirst(); cursor.getString(0) }
			assertTrue(rawMirror.all(SensitivePayloadCodec::isEncoded))
			assertTrue(SensitivePayloadCodec.isEncoded(rawOutbox))
			assertFalse(rawMirror.joinToString().contains(secret))
			assertFalse(rawOutbox.contains(secret))
			assertEquals(rule, db.rows("automationRules").values.single())
			assertEquals(run, db.rows("automationRuns").values.single())
			assertEquals(mutation.toString(), db.outboxItem("automation-create-secret")?.payload)
			val automationRows = db.outboxForOperations(setOf("automation.rule.create", "automation.rule.update"))
			assertEquals(listOf("automation-create-secret", "automation-update-secret"), automationRows.map { it.idemKey })
			assertEquals("failed", automationRows.last().status)
			assertEquals("automation_revision_conflict", automationRows.last().lastError)
		}

		MirrorDb(context).use { reopened ->
			assertEquals(rule, reopened.rows("automationRules").values.single())
			assertEquals(run, reopened.rows("automationRuns").values.single())
			val automationRows = reopened.outboxForOperations(setOf("automation.rule.create", "automation.rule.update"))
			assertEquals(2, automationRows.size)
			assertTrue(automationRows.all { it.payload == mutation.toString() })
		}
	}

	@Test
	fun deviceCommandSnapshotAndReceiptAcksCommitAtomicallyAndEncrypted() {
		val id = "11234567-89ab-4def-8abc-0123456789ab"
		val command = "{\"id\":\"$id\",\"kind\":\"message_compose\",\"body\":\"private draft\"}"
		val rows = mapOf("deviceCommands:$id" to command)
		MirrorDb(context).use { db ->
			assertEquals(1, db.replaceDeviceCommandRowsAndQueueAcks(rows, now = 1_000))
			assertEquals(0, db.replaceDeviceCommandRowsAndQueueAcks(rows, now = 2_000))
			val ack = db.pendingOutbox().single()
			assertEquals("phone.device.command.ack", ack.op)
			assertEquals("device-command-ack-$id", ack.idemKey)
			assertEquals(id, ack.payloadObject()["id"]?.jsonPrimitive?.content)
			assertTrue(
				db.enqueueOutbox(
					"phone.device.command.result",
					buildJsonObject { put("id", id); put("status", "failed"); put("message", "private draft") },
					"device-command-result-$id",
				),
			)
			assertEquals(
				listOf("phone.device.command.ack", "phone.device.command.result"),
				db.pendingOutbox().map(MirrorDb.OutboxItem::op),
			)

			val raw =
				db.readableDatabase.rawQuery(
					"SELECT payload FROM mirror WHERE entity = 'deviceCommands' UNION ALL SELECT payload FROM outbox WHERE idem_key IN (?, ?)",
					arrayOf(ack.idemKey, "device-command-result-$id"),
				).use { cursor -> buildList { while (cursor.moveToNext()) add(cursor.getString(0)) } }
			assertEquals(3, raw.size)
			assertTrue(raw.all(SensitivePayloadCodec::isEncoded))
			assertFalse(raw.joinToString().contains("private draft"))

			db.outboxAcked(ack.idemKey)
			assertEquals(1, db.replaceDeviceCommandRowsAndQueueAcks(rows, now = 3_000))
		}
	}

	@Test
	fun invalidDeviceCommandSnapshotRollsBackMirrorAndReceiptTogether() {
		val validId = "21234567-89ab-4def-8abc-0123456789ab"
		val valid = mapOf("deviceCommands:$validId" to "{\"id\":\"$validId\",\"kind\":\"timer_start\"}")
		MirrorDb(context).use { db ->
			db.replaceDeviceCommandRowsAndQueueAcks(valid, now = 1_000)
			assertThrows(IllegalArgumentException::class.java) {
				db.replaceDeviceCommandRowsAndQueueAcks(
					mapOf("deviceCommands:wrong" to "{\"id\":\"not-a-command-id\"}"),
					now = 2_000,
				)
			}
			assertEquals(valid.values.single(), db.rows("deviceCommands").values.single())
			assertEquals(listOf("device-command-ack-$validId"), db.pendingOutbox().map(MirrorDb.OutboxItem::idemKey))
		}
	}

	@Test
	fun phoneContextIsEncryptedDurableOrderedAndIdempotent() {
		val observationId = "01234567-89ab-4def-8abc-0123456789ab"
		val observation =
			buildJsonObject {
				put("id", observationId)
				put("schemaVersion", 1)
				put("kind", "location")
				put("observedAt", 1_000)
				put("source", "android")
				put("provenance", "fused_location")
				put("sensitivity", "precise_location")
				put("data", buildJsonObject { put("latitude", 37.9838); put("longitude", 23.7275) })
			}
		MirrorDb(context).use { db ->
			assertTrue(db.enqueuePhoneContextConfiguration(buildJsonObject { put("locationMode", "on_demand") }, "context-config"))
			assertTrue(db.enqueuePhoneContextObservation(observation, retentionDays = 30, idemKey = "context-observation", now = 1_001))
			assertFalse(db.enqueuePhoneContextObservation(observation, retentionDays = 30, idemKey = "context-observation-copy", now = 1_002))
			assertThrows(IllegalArgumentException::class.java) {
				db.enqueuePhoneContextObservation(
					JsonObject(observation + ("data" to buildJsonObject { put("latitude", 0.0); put("longitude", 0.0) })),
					retentionDays = 30,
					idemKey = "context-conflict",
					now = 1_003,
				)
			}
			assertTrue(
				db.enqueueOutbox(
					"phone.device.command.result",
					buildJsonObject { put("id", "11234567-89ab-4def-8abc-0123456789ab"); put("status", "executed"); put("observation_id", observationId) },
					"context-command-result",
				),
			)
			assertEquals(
				listOf("phone.context.configure", "phone.context.observe", "phone.device.command.result"),
				db.pendingOutbox(now = Long.MAX_VALUE).map { it.op },
			)
			assertEquals(observation.toString(), db.phoneContextObservation(observationId)?.payload)

			val raw =
				db.readableDatabase.rawQuery(
					"SELECT payload FROM phone_context_observation_cache WHERE observation_id = ?",
					arrayOf(observationId),
				).use { cursor -> cursor.moveToFirst(); cursor.getString(0) }
			val rawOutbox =
				db.readableDatabase.rawQuery(
					"SELECT payload FROM outbox WHERE idem_key = 'context-observation'",
					null,
				).use { cursor -> cursor.moveToFirst(); cursor.getString(0) }
			assertTrue(SensitivePayloadCodec.isEncoded(raw))
			assertTrue(SensitivePayloadCodec.isEncoded(rawOutbox))
			assertFalse(raw.contains("37.9838"))
			assertFalse(rawOutbox.contains("37.9838"))
			db.completeOutboxAcknowledgement("phone.context.observe", "context-observation")
			assertNull(db.phoneContextObservation(observationId))
		}

		MirrorDb(context).use { reopened ->
			assertNull(reopened.phoneContextObservation(observationId))
			assertEquals(0, reopened.phoneContextDataSummary().retained)
		}
	}

	@Test
	fun phoneContextRetentionAndPurgesAreCategoryScopedWithoutTouchingOtherWork() {
		fun observation(id: String, kind: String, observedAt: Long) =
			buildJsonObject {
				put("id", id)
				put("schemaVersion", 1)
				put("kind", kind)
				put("observedAt", observedAt)
				put("source", "android")
				put("provenance", if (kind == "activity") "activity_recognition" else "android_system")
				put("sensitivity", "device_context")
				put("data", buildJsonObject { put("private", kind) })
			}
		MirrorDb(context).use { db ->
			assertTrue(db.enqueuePhoneContextObservation(observation("01234567-89ab-4def-8abc-0123456789ab", "activity", 100), 1, "activity-old", now = 101))
			assertTrue(db.enqueuePhoneContextObservation(observation("11234567-89ab-4def-8abc-0123456789ab", "device_state", 200), 30, "device-new", now = 201))
			assertTrue(db.enqueueOutbox("todo.create", buildJsonObject { put("title", "Keep") }, "keep-todo"))
			assertEquals(1, db.prunePhoneContextObservations(now = 100 + 24L * 60 * 60 * 1_000 + 1))
			assertEquals(listOf("device_state"), db.phoneContextObservations().map { it.kind })
			assertFalse(db.pendingOutbox(now = Long.MAX_VALUE).any { it.idemKey == "activity-old" })

			assertTrue(db.purgePhoneContext("device_state", "purge-device-state", now = 500))
			assertTrue(db.phoneContextObservations().isEmpty())
			assertEquals(
				listOf("todo.create", "phone.context.purge"),
				db.pendingOutbox(now = Long.MAX_VALUE).map { it.op },
			)
		}
	}

	@Test
	fun accessibilityRunsAndAuditAreEncryptedDurableAndReplaySafe() {
		val commandId = "00000000-0000-4000-8000-000000000021"
		val request = "Publish the confidential draft"
		val event =
			MirrorDb.PhoneAccessibilityAuditEvent(
				eventId = "00000000-0000-4000-8000-000000000022",
				commandId = commandId,
				eventType = "reviewed",
				packageName = "com.example.editor",
				occurredAt = 100,
				detail = buildJsonObject { put("user_request", request) },
			)
		MirrorDb(context).use { db ->
			assertTrue(db.recordPhoneAccessibilityReview(commandId, "workflow:one", "authority:one", now = 99))
			assertTrue(db.recordPhoneAccessibilityReview(commandId, "workflow:one", "authority:two", now = 100))
			assertEquals("authority:two", db.phoneAccessibilityReviewAuthority(commandId))
			assertFalse(db.recordPhoneAccessibilityReview(commandId, "workflow:changed", "authority:changed", now = 101))
			assertEquals("authority:two", db.phoneAccessibilityReviewAuthority(commandId))
			assertTrue(db.preparePhoneAccessibilityRun(commandId, "sha256:one", confirmedAt = 90, now = 100))
			assertFalse(db.preparePhoneAccessibilityRun(commandId, "sha256:one", confirmedAt = 90, now = 101))
			assertFalse(db.claimPhoneAccessibilityRun(commandId, "sha256:changed", now = 102))
			assertTrue(db.claimPhoneAccessibilityRun(commandId, "sha256:one", now = 102))
			assertFalse(db.claimPhoneAccessibilityRun(commandId, "sha256:one", now = 103))
			assertTrue(db.advancePhoneAccessibilityRun(commandId, expectedStepIndex = 0, now = 104))
			assertFalse(db.advancePhoneAccessibilityRun(commandId, expectedStepIndex = 0, now = 105))
			assertTrue(db.appendPhoneAccessibilityAudit(event))
			assertFalse(db.appendPhoneAccessibilityAudit(event))
			assertTrue(db.finishPhoneAccessibilityRun(commandId, "completed", now = 110))
			assertFalse(db.finishPhoneAccessibilityRun(commandId, "completed", now = 111))

			val raw =
				db.readableDatabase.rawQuery(
					"SELECT payload FROM phone_accessibility_audit WHERE event_id = ?",
					arrayOf(event.eventId),
				).use { cursor -> cursor.moveToFirst(); cursor.getString(0) }
			assertTrue(SensitivePayloadCodec.isEncoded(raw))
			assertFalse(raw.contains(request))
			assertEquals(listOf("phone.accessibility.audit"), db.pendingOutbox(now = Long.MAX_VALUE).map { it.op })
		}

		MirrorDb(context).use { reopened ->
			assertEquals("completed", reopened.phoneAccessibilityRun(commandId)?.status)
			assertEquals(1, reopened.phoneAccessibilityRun(commandId)?.stepIndex)
			assertEquals(1, reopened.phoneAccessibilityAuditCount())
			assertEquals(request, reopened.phoneAccessibilityAudit(commandId).single().detail["user_request"]?.jsonPrimitive?.content)
			assertTrue(reopened.unfinishedPhoneAccessibilityRuns().isEmpty())
			reopened.clearPhoneAccessibilityData()
			assertEquals(null, reopened.phoneAccessibilityRun(commandId))
			assertEquals(null, reopened.phoneAccessibilityReviewAuthority(commandId))
			assertTrue(reopened.phoneAccessibilityAudit().isEmpty())
			assertTrue(reopened.pendingOutbox(now = Long.MAX_VALUE).isEmpty())
		}
	}

	@Test
	fun accessibilityHistoryDeletionPreservesOtherWritesAndQueuesCorePurge() {
		val commandId = "00000000-0000-4000-8000-000000000023"
		MirrorDb(context).use { db ->
			assertTrue(
					db.appendPhoneAccessibilityAudit(
					MirrorDb.PhoneAccessibilityAuditEvent(
						"00000000-0000-4000-8000-000000000024",
						commandId,
						eventType = "blocked",
						occurredAt = 100,
						detail = buildJsonObject { put("reason", "Declined") },
					),
				),
			)
			assertTrue(db.enqueueOutbox("todo.create", buildJsonObject { put("title", "Keep") }, "keep-todo"))
			assertTrue(db.clearPhoneAccessibilityDataAndEnqueuePurge("purge-accessibility"))
			assertEquals(0, db.phoneAccessibilityAuditCount())
			assertEquals(
				listOf("todo.create", "phone.accessibility.purge"),
				db.pendingOutbox(now = Long.MAX_VALUE).map { it.op },
			)
		}
	}

	@Test
	fun acknowledgedAccessibilityAuditIsRemovedFromThePhone() {
		val eventId = "00000000-0000-4000-8000-000000000025"
		MirrorDb(context).use { db ->
			assertTrue(
				db.appendPhoneAccessibilityAudit(
					MirrorDb.PhoneAccessibilityAuditEvent(
						eventId = eventId,
						commandId = "00000000-0000-4000-8000-000000000026",
						eventType = "completed",
						occurredAt = 100,
					),
					),
				)
				val write = db.pendingOutbox(now = Long.MAX_VALUE).single()
			db.completeOutboxAcknowledgement(write.op, write.idemKey)
			assertEquals(0, db.phoneAccessibilityAuditCount())
		}
	}

	@Test
	fun contextPreferencesAndPlacesAreEncryptedInTheMirror() {
		val place = "{\"id\":\"01234567-89ab-4def-8abc-0123456789ab\",\"name\":\"Home\",\"latitude\":37.9}"
		MirrorDb(context).use { db ->
			db.replaceRows("contextPreferences", mapOf("contextPreferences:phone" to "{\"locationMode\":\"background\"}"))
			db.replaceRows("contextPlaces", mapOf("contextPlaces:home" to place))
			val raw =
				db.readableDatabase.rawQuery(
					"SELECT payload FROM mirror WHERE entity IN ('contextPreferences', 'contextPlaces') ORDER BY entity",
					null,
				).use { cursor -> buildList { while (cursor.moveToNext()) add(cursor.getString(0)) } }
			assertTrue(raw.all(SensitivePayloadCodec::isEncoded))
			assertFalse(raw.joinToString().contains("Home"))
			assertEquals(place, db.rows("contextPlaces").values.single())
		}
	}

	@Test
	fun calendarContentAndProviderWritesAreEncryptedWhileEventScanIdentityRemainsDurable() {
		val secret = "Private medical appointment"
		val payload = buildJsonObject { put("title", secret) }
		MirrorDb(context).use { db ->
			db.replaceRows("events", mapOf("events:1" to payload.toString()))
			db.replaceRows("calendarLinks", mapOf("calendarLinks:1" to payload.toString()))
			assertTrue(db.enqueueOutbox("phone.calendar.event.upsert", payload, "calendar-upsert-secret"))
			assertTrue(db.hasUnresolvedPhoneCalendarEventChanges())
			db.markPhoneCalendarEventSeen("10", "42", "etag-a", generation = 100, now = 101)
			db.markPhoneCalendarEventSeen("10", "43", "etag-b", generation = 99, now = 101)

			val rawMirror =
				db.readableDatabase.rawQuery(
					"SELECT payload FROM mirror WHERE entity IN ('events', 'calendarLinks')",
					null,
				).use { cursor -> buildList { while (cursor.moveToNext()) add(cursor.getString(0)) } }
			val rawOutbox =
				db.readableDatabase.rawQuery(
					"SELECT payload FROM outbox WHERE idem_key = 'calendar-upsert-secret'",
					null,
				).use { cursor -> cursor.moveToFirst(); cursor.getString(0) }
			assertTrue(rawMirror.all(SensitivePayloadCodec::isEncoded))
			assertTrue(SensitivePayloadCodec.isEncoded(rawOutbox))
			assertFalse(rawMirror.joinToString().contains(secret))
			assertFalse(rawOutbox.contains(secret))
			assertTrue(db.rows("events").values.single().contains(secret))
			assertEquals(payload.toString(), db.pendingOutbox().single().payload)
			assertEquals(mapOf("42" to "etag-a", "43" to "etag-b"), db.phoneCalendarEventEtags("10"))
			assertEquals(listOf("43"), db.stalePhoneCalendarEvents("10", generation = 100))
			assertTrue(db.removePhoneCalendarEventCache("10", "43"))
			db.outboxAcked("calendar-upsert-secret")
			assertFalse(db.hasUnresolvedPhoneCalendarEventChanges())
		}

		MirrorDb(context).use { reopened ->
			assertTrue(reopened.rows("events").values.single().contains(secret))
			assertEquals(mapOf("42" to "etag-a"), reopened.phoneCalendarEventEtags("10"))
		}
	}

	@Test
	fun calendarDataSummaryAndFailedRetryAreCategoryScoped() {
		MirrorDb(context).use { db ->
			db.replaceRows("deviceCalendars", mapOf("deviceCalendars:10" to "{\"provider_calendar_id\":\"10\"}"))
			db.replaceRows(
				"calendarLinks",
				mapOf(
					"calendarLinks:imported" to "{\"entity_type\":\"event\",\"ownership\":\"device_only\"}",
					"calendarLinks:linked" to "{\"entity_type\":\"event\",\"ownership\":\"linked\"}",
				),
			)
			assertTrue(db.enqueueOutbox("phone.calendar.event.upsert", buildJsonObject { put("id", "pending") }, "calendar-pending"))
			assertTrue(db.enqueueOutbox("phone.calendar.event.remove", buildJsonObject { put("id", "failed") }, "calendar-failed"))
			db.outboxError("calendar-failed", "rejected", retryable = false)
			assertTrue(db.enqueueOutbox("todo.create", buildJsonObject { put("title", "Keep") }, "todo-failed"))
			db.outboxError("todo-failed", "rejected", retryable = false)

			assertEquals(
				MirrorDb.PhoneCalendarDataSummary(
					calendars = 1,
					links = 2,
					importedEvents = 1,
					preservedEvents = 1,
					pendingChanges = 1,
					failedChanges = 1,
				),
				db.phoneCalendarDataSummary(),
			)
			assertEquals(1, db.retryFailedPhoneCalendarOutbox())
			assertEquals(2, db.phoneCalendarDataSummary().pendingChanges)
			assertEquals(0, db.phoneCalendarDataSummary().failedChanges)
			assertEquals(listOf("todo-failed"), db.failedOutbox().map { it.idemKey })
		}
	}

	@Test
	fun contactProviderIdentityIsStableAppPrivateAndNeverPlacedInTheOutbox() {
		val providerReference = "content://com.android.contacts/contacts/lookup/private-key/42"
		MirrorDb(context).use { db ->
			val first = db.phoneContactId(providerReference, providerIdentity = "private-key", now = 100)
			val movedReference = "content://com.android.contacts/contacts/lookup/private-key/99"
			val second = db.phoneContactId(movedReference, providerIdentity = "private-key", now = 200)
			assertEquals(first, second)
			assertEquals(movedReference, db.phoneContactProviderReference(first))
			val raw =
				db.readableDatabase.rawQuery(
					"SELECT provider_reference FROM phone_contact_provider_map WHERE contact_id = ?",
					arrayOf(first),
				).use { cursor -> cursor.moveToFirst(); cursor.getString(0) }
			assertEquals(movedReference, raw)
		}
	}

	@Test
	fun contactIdIsNeverReboundFromAReusedNumericAndroidId() {
		MirrorDb(context).use { db ->
			val first =
				db.phoneContactId(
					"content://com.android.contacts/contacts/lookup/old-key/42",
					providerIdentity = "old-key",
					now = 100,
				)
			val rebound =
				db.phoneContactId(
					"content://com.android.contacts/contacts/lookup/new-key/42",
					providerIdentity = "new-key",
					now = 200,
				)
			assertFalse(first == rebound)
			assertEquals("content://com.android.contacts/contacts/lookup/old-key/42", db.phoneContactProviderReference(first))
		}
	}

	@Test
	fun contactSnapshotKeepsOnlyProviderStateAndEncryptsBatchedOutbox() {
		MirrorDb(context).use { db ->
			val sourceRecords =
				(0 until 101).map { index ->
					val contactId = db.phoneContactId("content://contacts/lookup/key-$index/$index", now = 100)
					val payload =
						buildJsonObject {
							put("id", contactId)
							put("schemaVersion", 1)
							put("providerFingerprint", "a".repeat(64))
							put("displayName", "Private contact $index")
							put("sourceUpdatedAt", 90)
							put("observedAt", 100)
						}.toString()
					MirrorDb.PhoneContactSnapshotRecord(contactId, payload, 90, 100)
				}
			var iteratorRequested = false
			val records = object : AbstractList<MirrorDb.PhoneContactSnapshotRecord>() {
				override val size: Int get() = sourceRecords.size
				override fun get(index: Int) = sourceRecords[index]
				override fun iterator(): Iterator<MirrorDb.PhoneContactSnapshotRecord> {
					check(!iteratorRequested) { "The full contact snapshot was traversed more than once" }
					iteratorRequested = true
					return sourceRecords.iterator()
				}
			}
			assertTrue(
				db.replacePhoneContactSnapshot(
					mode = "all",
					fields = setOf("names", "phone_numbers"),
					records = records,
					scanId = "00000000-0000-4000-8000-000000000001",
					now = 100,
				),
			)
			assertEquals(
				listOf(
					"phone.contact.configure",
					"phone.contact.scan.begin",
					"phone.contact.batch",
					"phone.contact.batch",
					"phone.contact.scan.finish",
				),
				db.pendingOutbox(limit = 20).map { it.op },
			)
			assertEquals(100, db.pendingOutbox(limit = 20)[2].payloadObject()["contacts"]?.jsonArray?.size)
			assertEquals(1, db.pendingOutbox(limit = 20)[3].payloadObject()["contacts"]?.jsonArray?.size)
			assertEquals(MirrorDb.PhoneContactDataSummary(retained = 101, pendingChanges = 5), db.phoneContactDataSummary())
			val rawOutbox =
				db.readableDatabase.rawQuery("SELECT payload FROM outbox WHERE op = 'phone.contact.batch' LIMIT 1", null).use { cursor ->
					cursor.moveToFirst()
					cursor.getString(0)
				}
			assertTrue(SensitivePayloadCodec.isEncoded(rawOutbox))
			assertFalse(rawOutbox.contains("Private contact"))
			assertFalse(db.readableDatabase.rawQuery("SELECT 1 FROM sqlite_master WHERE name='phone_contact_cache'", null).use { it.moveToFirst() })
		}

		MirrorDb(context).use { reopened ->
			assertEquals(101, reopened.phoneContactProviderStates().count { it.included })
			assertEquals(5, reopened.pendingOutbox(limit = 20).size)
		}
	}

	@Test
	fun contactSnapshotBatchesStayWithinTheServerPayloadLimit() {
		MirrorDb(context).use { db ->
			val records = (0 until 12).map { index ->
				val contactId = db.phoneContactId("content://contacts/lookup/large-$index/$index", now = 100)
				val payload = buildJsonObject {
					put("id", contactId)
					put("schemaVersion", 1)
					put("providerFingerprint", "a".repeat(64))
					put("displayName", "Large contact $index")
					put("notes", "n".repeat(200_000))
					put("sourceUpdatedAt", 90)
					put("observedAt", 100)
				}.toString()
				MirrorDb.PhoneContactSnapshotRecord(contactId, payload, 90, 100)
			}

			assertTrue(db.replacePhoneContactSnapshot("all", setOf("names", "notes"), records, now = 100))

			val batches = db.pendingOutbox(limit = 100).filter { it.op == "phone.contact.batch" }
			assertTrue(batches.size > 1)
			assertTrue(batches.all { it.payloadObject().toString().toByteArray(Charsets.UTF_8).size <= 2 * 1_024 * 1_024 })
		}
	}

	@Test
	fun incrementalContactChangesAreConsumedOnceAndBatchedByEncodedSize() {
		MirrorDb(context).use { db ->
			val sourceRecords = (0 until 12).map { index ->
				val contactId = db.phoneContactId("content://contacts/lookup/incremental-$index/$index", now = 100)
				val payload = buildJsonObject {
					put("id", contactId)
					put("schemaVersion", 1)
					put("providerFingerprint", "c".repeat(64))
					put("displayName", "Incremental $index")
					put("notes", "n".repeat(200_000))
					put("sourceUpdatedAt", 90)
					put("observedAt", 100)
				}.toString()
				MirrorDb.PhoneContactSnapshotRecord(contactId, payload, 90, 100)
			}
			var iteratorRequested = false
			val records = object : AbstractList<MirrorDb.PhoneContactSnapshotRecord>() {
				override val size: Int get() = sourceRecords.size
				override fun get(index: Int) = sourceRecords[index]
				override fun iterator(): Iterator<MirrorDb.PhoneContactSnapshotRecord> {
					check(!iteratorRequested) { "Incremental contacts were traversed more than once" }
					iteratorRequested = true
					return sourceRecords.iterator()
				}
			}

			assertTrue(db.enqueuePhoneContactChanges(records, emptyList(), now = 100))
			val batches = db.pendingOutbox(limit = 20).filter { it.op == "phone.contact.changes" }
			assertTrue(batches.size > 1)
			assertTrue(batches.all { it.payloadObject().toString().toByteArray().size <= 2 * 1_024 * 1_024 })
		}
	}

	@Test
	fun contactDisableRetainsProviderMappingWhileExplicitPurgeDeletesIt() {
		MirrorDb(context).use { db ->
			val contactId = db.phoneContactId("content://contacts/lookup/key/1", now = 100)
			val payload =
				buildJsonObject {
					put("id", contactId)
					put("schemaVersion", 1)
					put("providerFingerprint", "a".repeat(64))
					put("displayName", "Retained person")
					put("sourceUpdatedAt", 90)
					put("observedAt", 100)
				}.toString()
			assertTrue(
				db.replacePhoneContactSnapshot(
					"selected",
					setOf("names"),
					listOf(MirrorDb.PhoneContactSnapshotRecord(contactId, payload, 90, 100)),
					now = 100,
				),
			)
			assertTrue(db.disablePhoneContacts("selected", setOf("names"), now = 200))
			assertEquals(1, db.phoneContactProviderStates().count { it.included })
			assertEquals(listOf("phone.contact.configure"), db.pendingOutbox().map { it.op })
			assertFalse(db.pendingOutbox().single().payloadObject()["enabled"]!!.jsonPrimitive.content.toBoolean())

			assertTrue(db.purgePhoneContacts(now = 300))
			assertTrue(db.phoneContactProviderStates().isEmpty())
			assertEquals(null, db.phoneContactProviderReference(contactId))
			assertEquals(listOf("phone.contact.purge"), db.pendingOutbox().map { it.op })
		}
	}

	@Test
	fun contactMutationTargetCarriesCurrentScopeAndRevision() {
		MirrorDb(context).use { db ->
			val contactId = db.phoneContactId("content://contacts/lookup/scope/1", providerIdentity = "scope", now = 100)
			assertTrue(db.setPhoneContactSelected(contactId, true, now = 110))
			val payload = buildJsonObject {
				put("id", contactId)
				put("schemaVersion", 1)
				put("providerFingerprint", "b".repeat(64))
				put("displayName", "Scoped Ada")
				put("sourceUpdatedAt", 90)
				put("observedAt", 100)
			}.toString()
			assertTrue(db.replacePhoneContactSnapshot("selected", setOf("names"), listOf(MirrorDb.PhoneContactSnapshotRecord(contactId, payload, 90, 100)), now = 120))

			assertEquals(
				MirrorDb.PhoneContactMutationTarget("content://contacts/lookup/scope/1", included = true, selected = true, providerFingerprint = "b".repeat(64)),
				db.phoneContactMutationTarget(contactId),
			)
			assertTrue(db.removePhoneContactSelection(contactId, now = 130))
			assertEquals(false, db.phoneContactMutationTarget(contactId)?.included)
			val removal = db.pendingOutbox(now = Long.MAX_VALUE).last { it.op == "phone.contact.changes" }
			assertEquals(
				"b".repeat(64),
				removal.payloadObject()["removals"]!!.jsonArray.single().jsonObject["expectedProviderFingerprint"]!!.jsonPrimitive.content,
			)
		}
	}

	@Test
	fun defaultContactFieldsIncludingNotesCanBeConfigured() {
		MirrorDb(context).use { db ->
			assertTrue(
				db.configurePhoneContacts(
					"all",
					setOf("names", "phone_numbers", "email_addresses", "organizations", "birthdays", "relationships", "notes"),
					now = 100,
				),
			)
		}
	}

	@Test
	fun calendarProviderWriteClaimsAreLeasedIdentityBoundAndPrunable() {
		MirrorDb(context).use { db ->
			assertTrue(db.claimPhoneCalendarLinkWrite("link-1", "create", "etag-a", now = 100, leaseMs = 50))
			assertFalse(db.claimPhoneCalendarLinkWrite("link-1", "create", "etag-a", now = 149, leaseMs = 50))
			assertTrue(db.claimPhoneCalendarLinkWrite("link-1", "create", "etag-a", now = 150, leaseMs = 50))
			assertFalse(db.markPhoneCalendarLinkWriteReported("link-1", "update", "etag-a", now = 151))
			assertTrue(db.markPhoneCalendarLinkWriteReported("link-1", "create", "etag-a", now = 152))
			assertFalse(db.claimPhoneCalendarLinkWrite("link-1", "create", "etag-a", now = 1_000, leaseMs = 50))

			assertTrue(db.claimPhoneCalendarLinkWrite("link-1", "update", "etag-b", now = 1_001, leaseMs = 50))
			assertTrue(db.claimPhoneCalendarLinkWrite("link-2", "delete", "deleted", now = 1_002, leaseMs = 50))
			db.prunePhoneCalendarLinkWrites(setOf("link-1"))
			assertEquals(
				listOf("link-1"),
				db.readableDatabase.rawQuery(
					"SELECT link_id FROM phone_calendar_link_delivery ORDER BY link_id",
					null,
				).use { cursor -> buildList { while (cursor.moveToNext()) add(cursor.getString(0)) } },
			)
		}
	}

	@Test
	fun upgradingAnInstalledCachePreservesAndProtectsSensitiveCommands() {
		MirrorDb(context).use { db ->
			db.writableDatabase.execSQL(
				"INSERT INTO mirror(entity, rowkey, payload, updated_at) VALUES ('phoneCommands', 'legacy', '{\"input_text\":\"legacy secret\"}', 1)",
			)
			db.writableDatabase.execSQL("DROP TABLE maintenance_state")
			db.writableDatabase.version = 27
		}
		MirrorDb(context).use { reopened ->
			assertTrue(reopened.rows("phoneCommands").values.single().contains("legacy secret"))
			val raw =
				reopened.readableDatabase.rawQuery(
					"SELECT payload FROM mirror WHERE entity = 'phoneCommands'",
					null,
				).use { cursor -> cursor.moveToFirst(); cursor.getString(0) }
			assertTrue(SensitivePayloadCodec.isEncoded(raw))
			assertFalse(raw.contains("legacy secret"))
		}
	}

	@Test
	fun notificationCommandClaimsAreDurableAndSingleUse() {
		MirrorDb(context).use { db ->
			assertTrue(db.markPhoneNotificationCommandAwaiting("command-1", 42, now = 100))
			assertFalse(db.markPhoneNotificationCommandAwaiting("command-1", 42, now = 101))
			assertTrue(db.claimPhoneNotificationCommand("command-1", now = 200))
			assertFalse(db.claimPhoneNotificationCommand("command-1", now = 201))
		}

		MirrorDb(context).use { reopened ->
			assertEquals("processing", reopened.phoneNotificationCommandDeliveries()["command-1"]?.status)
			reopened.markPhoneNotificationCommandReported("command-1", 42, now = 300)
			assertEquals("reported", reopened.phoneNotificationCommandDeliveries()["command-1"]?.status)
			reopened.markPhoneNotificationCommandReported("expired-without-alert", 43, now = 301)
			assertEquals("reported", reopened.phoneNotificationCommandDeliveries()["expired-without-alert"]?.status)
			reopened.removePhoneNotificationCommandDelivery("command-1")
			assertFalse("command-1" in reopened.phoneNotificationCommandDeliveries())
		}
	}

	@Test
	fun offlineCreatesProjectAcrossProcessDeathAndReconcileWithoutDisappearing() {
		val prepared =
			prepareOfflineMutation(
				"todo.create",
				buildJsonObject { put("title", "Created offline") },
				emptyList(),
				emptyList(),
			) { "11111111-1111-4111-8111-111111111111" }
		val localId = prepared[LOCAL_ENTITY_ID]!!.jsonPrimitive.content.toInt()
		MirrorDb(context).use { db ->
			assertTrue(db.enqueueOutbox("todo.create", prepared, "offline-create-key"))
			assertEquals(localId, db.projectedRows("todos").single()["id"]!!.jsonPrimitive.content.toInt())
			val rawOutbox =
				db.readableDatabase.rawQuery("SELECT payload FROM outbox WHERE idem_key = 'offline-create-key'", null).use {
					it.moveToFirst()
					it.getString(0)
				}
			assertTrue(SensitivePayloadCodec.isEncoded(rawOutbox))
		}

		MirrorDb(context).use { reopened ->
			assertEquals("Created offline", reopened.projectedRows("todos").single()["title"]!!.jsonPrimitive.content)
			assertTrue(reopened.prepareOutboxAcknowledgement("todo.create", "offline-create-key", buildJsonObject { put("id", 51) }, now = 100))
			reopened.completeOutboxAcknowledgement("todo.create", "offline-create-key")
			assertEquals(51, reopened.projectedRows("todos").single()["id"]!!.jsonPrimitive.content.toInt())
			assertEquals(51, reopened.remoteIdForLocal("todos", localId))
			assertTrue(
				reopened.enqueueOutbox(
					"todo.update",
					buildJsonObject { put("id", localId); put("done", true) },
					"offline-update-key",
				),
			)
			val wire =
				resolveOfflineWirePayload(
					"todo.update",
					reopened.outboxItem("offline-update-key")!!.payloadObject(),
					remoteIdFor = reopened::remoteIdForLocal,
				)
			assertEquals(51, (wire as OfflineWirePayload.Ready).payload["id"]!!.jsonPrimitive.content.toInt())
		}

		MirrorDb(context).use { reopened ->
			reopened.replaceRows("todos", mapOf("todos:51" to "{\"id\":51,\"title\":\"Created offline\",\"done\":false}"))
			val projected = reopened.projectedRows("todos").single()
			assertEquals(51, projected["id"]!!.jsonPrimitive.content.toInt())
			assertEquals("true", projected["done"]!!.jsonPrimitive.content)
			val rawMirror =
				reopened.readableDatabase.rawQuery("SELECT payload FROM mirror WHERE entity = 'todos'", null).use {
					it.moveToFirst()
					it.getString(0)
				}
			assertTrue(SensitivePayloadCodec.isEncoded(rawMirror))
		}
	}

	@Test
	fun offlineMemoryIdentityAndCachedQueryCatalogSurviveProcessDeath() {
		val params = buildJsonObject { put("limit", 25); put("offset", 0) }
		val prepared =
			prepareOfflineMutation(
				"memory.create",
				buildJsonObject { put("content", "Created offline") },
				emptyList(),
				emptyList(),
			) { "memory-ref" }
		val localId = prepared[LOCAL_RPC_ENTITY_ID]!!.jsonPrimitive.content
		MirrorDb(context).use { db ->
			assertTrue(db.enqueueOutbox("memory.create", prepared, "memory-create-key"))
			db.cacheRpc("memory.list", params, buildJsonObject { put("items", buildJsonArray {}); put("total", 0) })
		}

		MirrorDb(context).use { reopened ->
			assertTrue(reopened.hasRpcLocalEntityReference("memory", localId))
			assertEquals(listOf("memory.list" to params), reopened.cachedRpcRequests(setOf("memory.list")))
			assertTrue(
				reopened.prepareOutboxAcknowledgement(
					"memory.create",
					"memory-create-key",
					buildJsonObject { put("id", "remote-memory") },
					now = 100,
				),
			)
			reopened.completeOutboxAcknowledgement("memory.create", "memory-create-key")
			assertEquals("remote-memory", reopened.remoteRpcIdForLocal("memory", localId))
			assertTrue(
				reopened.enqueueOutbox(
					"memory.update",
					buildJsonObject { put("id", localId); put("content", "Edited") },
					"memory-update-key",
				),
			)
			val projected =
				resolveRpcProjectionPayload(
					"memory.update",
					reopened.outboxItem("memory-update-key")!!.payloadObject(),
					reopened::remoteRpcIdForLocal,
				)
			assertEquals("remote-memory", projected["id"]!!.jsonPrimitive.content)
			reopened.deleteCachedRpc("memory.list", params)
			assertTrue(reopened.cachedRpcRequests(setOf("memory.list")).isEmpty())
		}
	}

	@Test
	fun offlineCalendarLinkIdentityProjectsAcrossProcessDeathAndAcknowledgement() {
		val prepared =
			prepareOfflineMutation(
				"phone.calendar.link",
				buildJsonObject { put("provider_calendar_id", "work"); put("event_id", 7) },
				emptyList(),
				emptyList(),
			) { "calendar-ref" }
		val localId = prepared[LOCAL_RPC_ENTITY_ID]!!.jsonPrimitive.content
		MirrorDb(context).use { db ->
			assertTrue(db.enqueueOutbox("phone.calendar.link", prepared, "calendar-link-key"))
			val projected = db.projectedRows("calendarLinks").single()
			assertEquals(localId, projected["id"]!!.jsonPrimitive.content)
			assertEquals("pending_create", projected["state"]!!.jsonPrimitive.content)
		}

		MirrorDb(context).use { reopened ->
			assertTrue(reopened.hasRpcLocalEntityReference("calendarLink", localId))
			assertEquals(localId, reopened.projectedRows("calendarLinks").single()["id"]!!.jsonPrimitive.content)
			assertTrue(
				reopened.prepareOutboxAcknowledgement(
					"phone.calendar.link",
					"calendar-link-key",
					buildJsonObject { put("linkId", "remote-link"); put("state", "pending_create") },
					now = 100,
				),
			)
			reopened.completeOutboxAcknowledgement("phone.calendar.link", "calendar-link-key")
			assertEquals("remote-link", reopened.remoteRpcIdForLocal("calendarLink", localId))
			assertEquals("remote-link", reopened.projectedRows("calendarLinks").single()["id"]!!.jsonPrimitive.content)

			assertTrue(
				reopened.enqueueOutbox(
					"phone.calendar.move",
					buildJsonObject { put("link_id", localId); put("provider_calendar_id", "personal") },
					"calendar-move-key",
				),
			)
			val moved = reopened.projectedRows("calendarLinks").single()
			assertEquals("remote-link", moved["id"]!!.jsonPrimitive.content)
			assertEquals("personal", moved["provider_calendar_id"]!!.jsonPrimitive.content)
			val wire =
				resolveOfflineWirePayload(
					"phone.calendar.move",
					reopened.outboxItem("calendar-move-key")!!.payloadObject(),
					remoteRpcIdFor = reopened::remoteRpcIdForLocal,
					remoteIdFor = { _, _ -> null },
				)
			assertEquals("remote-link", (wire as OfflineWirePayload.Ready).payload["link_id"]!!.jsonPrimitive.content)
		}
	}

	@Test
	fun upgradeToCalendarLinkReferencesPreservesExistingMemoryIdentity() {
		MirrorDb(context).use { current ->
			val prepared =
				prepareOfflineMutation(
					"memory.create",
					buildJsonObject { put("content", "Remember this") },
					emptyList(),
					emptyList(),
				) { "memory-ref" }
			assertTrue(current.enqueueOutbox("memory.create", prepared, "memory-create-key"))
			assertTrue(
				current.prepareOutboxAcknowledgement(
					"memory.create",
					"memory-create-key",
					buildJsonObject { put("id", "remote-memory") },
					now = 100,
				),
			)
			current.completeOutboxAcknowledgement("memory.create", "memory-create-key")
			current.writableDatabase.version = 23
		}

		MirrorDb(context).use { upgraded ->
			assertEquals("remote-memory", upgraded.remoteRpcIdForLocal("memory", "local-memory-memory-ref"))
			val calendarLink =
				prepareOfflineMutation(
					"phone.calendar.link",
					buildJsonObject { put("provider_calendar_id", "work"); put("event_id", 7) },
					emptyList(),
					emptyList(),
				) { "calendar-ref" }
			assertTrue(upgraded.enqueueOutbox("phone.calendar.link", calendarLink, "calendar-link-key"))
			assertTrue(upgraded.hasRpcLocalEntityReference("calendarLink", "local-calendar-link-calendar-ref"))
		}
	}

	@Test
	fun upgradeBackfillsLegacyQueuedClearHistoryProjection() {
		MirrorDb(context).use { current ->
			current.replaceRows(
				"messages",
				mapOf(
					"messages:10" to """{"id":10,"session_id":"chat-a","role":"user","content":"Old"}""",
					"messages:11" to """{"id":11,"session_id":"chat-b","role":"user","content":"Other"}""",
				),
			)
			assertTrue(current.enqueueOutbox("session.clear", buildJsonObject { put("sessionId", "chat-a") }, "legacy-clear"))
			assertTrue(current.chatHistoryProjections("chat-a").isEmpty())
			current.writableDatabase.execSQL("DROP TABLE chat_history_projections")
			current.writableDatabase.version = 24
		}

		MirrorDb(context).use { upgraded ->
			val projection = upgraded.chatHistoryProjections("chat-a").single()
			assertEquals("legacy-clear", projection.idemKey)
			assertEquals(setOf("10"), projection.removedIds)
			assertEquals(null, projection.ackedAt)
		}
	}

	@Test
	fun queuedChatStopProjectsAcrossFailureProcessDeathAndAcknowledgement() {
		val running = """{"id":"run-a","ref_id":"chat-a","status":"running","updated_at":10}"""
		MirrorDb(context).use { db ->
			db.replaceRows("runs", mapOf("runs:run-a" to running))
			assertTrue(db.enqueueOutbox("chat.stop", buildJsonObject { put("sessionId", "chat-a") }, "stop-chat"))
			assertEquals("interrupted", db.projectedRows("runs").single()["status"]!!.jsonPrimitive.content)
		}
		MirrorDb(context).use { reopened ->
			assertEquals("interrupted", reopened.projectedRows("runs").single()["status"]!!.jsonPrimitive.content)
			reopened.outboxError("stop-chat", "offline", retryable = false)
			assertEquals("interrupted", reopened.projectedRows("runs").single()["status"]!!.jsonPrimitive.content)
			assertTrue(reopened.discardOutbox("stop-chat"))
			assertEquals("running", reopened.projectedRows("runs").single()["status"]!!.jsonPrimitive.content)

			assertTrue(reopened.enqueueOutbox("chat.stop", buildJsonObject { put("runId", "run-a") }, "stop-run"))
			assertTrue(reopened.prepareOutboxAcknowledgement("chat.stop", "stop-run", null, now = 100))
			reopened.completeOutboxAcknowledgement("chat.stop", "stop-run")
			assertTrue(reopened.outboxForOperations(setOf("chat.stop")).isEmpty())
			assertEquals("interrupted", reopened.rows("runs").values.single().let { Json.parseToJsonElement(it).jsonObject }["status"]!!.jsonPrimitive.content)
		}
	}

	@Test
	fun outboxSeparatesTerminalFailuresFromRetryableBackoff() {
		MirrorDb(context).use { db ->
			val payload = buildJsonObject { put("title", "Call the bank") }
			assertTrue(db.enqueueOutbox("todo.create", payload, "terminal-key-1234"))
			db.outboxError("terminal-key-1234", "title_required", retryable = false, now = 1_000)
			assertTrue(db.pendingOutbox(now = Long.MAX_VALUE).isEmpty())
			assertEquals("failed", db.failedOutbox().single().status)

			assertTrue(db.retryOutbox("terminal-key-1234"))
			assertEquals("terminal-key-1234", db.pendingOutbox(now = 0).single().idemKey)
			db.outboxError("terminal-key-1234", "offline", retryable = true, now = 2_000)
			assertTrue(db.pendingOutbox(now = 3_999).isEmpty())
			val retry = db.pendingOutbox(now = 4_000).single()
			assertTrue(retry.retryable)
			assertEquals(1, retry.attempts)
			assertEquals(4_000, retry.nextAttemptAt)
			db.outboxAcked(retry.idemKey)
			assertTrue(db.pendingOutbox(now = Long.MAX_VALUE).isEmpty())
			assertFalse(db.retryOutbox("missing-key-1234"))
		}
	}

	@Test
	fun explicitConflictResolutionRebasesAgainstCanonicalStateWithAFreshIdempotencyKey() {
		MirrorDb(context).use { db ->
			db.replaceRows(
				"todos",
				mapOf(
					"todos:7" to
						"""{"id":7,"title":"Changed on Core","description":"","done":0,"priority":"normal","tags":"[]","dependencies":"[]","due_at":null,"metadata":"{}","sort_order":"1024","archived_at":null,"recurrence":null}""",
				),
			)
			val local =
				buildJsonObject {
					put("id", 7)
					put("title", "Changed on phone")
					put("ifMatch", buildJsonObject { put("title", "Original") })
				}
			assertTrue(db.enqueueOutbox("todo.update", local, "todo-conflict-old-key"))
			db.outboxError("todo-conflict-old-key", "todo_conflict", retryable = false)

			assertTrue(db.rebaseFailedEntityConflict("todo-conflict-old-key", "todo-conflict-new-key"))

			assertEquals(null, db.outboxItem("todo-conflict-old-key"))
			val recovered = db.outboxItem("todo-conflict-new-key")!!
			assertEquals("pending", recovered.status)
			assertEquals("Changed on phone", recovered.payloadObject()["title"]!!.jsonPrimitive.content)
			assertEquals(
				"Changed on Core",
				(recovered.payloadObject()["ifMatch"] as JsonObject)["title"]!!.jsonPrimitive.content,
			)
			assertEquals("Changed on phone", db.projectedRows("todos").single()["title"]!!.jsonPrimitive.content)
		}
	}

	@Test
	fun normalEditorSaveAmendsAConflictAndClearsItsDraftAtomically() {
		MirrorDb(context).use { db ->
			db.replaceRows(
				"events",
				mapOf(
					"events:4" to
						"""{"id":4,"title":"Changed on Core","description":"","all_day":0,"metadata":"{}","at":"{\"day\":29,\"month\":8,\"year\":2026}","duration":"PT0S","recurrence":null}""",
				),
			)
			val rejected =
				buildJsonObject {
					put("id", 4)
					put("title", "First phone version")
					put("ifMatch", buildJsonObject { put("title", "Original") })
				}
			assertTrue(db.enqueueOutbox("event.update", rejected, "event-conflict-old-key"))
			db.outboxError("event-conflict-old-key", "event_conflict", retryable = false)
			db.saveDraft("event:4", "unfinished")

			val result =
				db.amendFailedEntityConflictWithDraftUpdates(
					"event.update",
					buildJsonObject { put("id", 4); put("title", "Amended phone version") },
					"event-conflict-amended-key",
					mapOf("event:4" to null),
				)

			assertEquals(ConflictAmendResult.AMENDED, result)
			assertEquals(null, db.loadDraft("event:4"))
			assertTrue(db.failedOutbox().isEmpty())
			val amended = db.outboxItem("event-conflict-amended-key")!!.payloadObject()
			assertEquals("Amended phone version", amended["title"]!!.jsonPrimitive.content)
			assertEquals("Changed on Core", (amended["ifMatch"] as JsonObject)["title"]!!.jsonPrimitive.content)
		}
	}

	@Test
	fun everyNewOutboxRowReportsSuccessAndDuplicateKeysReportFailure() {
		MirrorDb(context).use { db ->
			val payload = buildJsonObject { put("title", "Queued") }
			assertTrue(db.enqueueOutbox("todo.create", payload, "first-write-key"))
			assertTrue(db.enqueueOutbox("todo.create", payload, "second-write-key"))
			assertFalse(db.enqueueOutbox("todo.create", payload, "second-write-key"))
			assertEquals(listOf("first-write-key", "second-write-key"), db.pendingOutbox().map { it.idemKey })
		}
	}

	@Test
	fun editedResendQueuesAtomicallyAndDiscardingItsFailedReplacementCascades() {
		MirrorDb(context).use { db ->
			db.saveDraft("chat:edit-active:chat-a", "11")
			db.saveDraft("chat:edit-draft:chat-a:11", "edited")
			assertTrue(db.enqueueOutbox("chat.send", buildJsonObject { put("content", "stale") }, "stale-send"))
			val replacement =
				buildJsonObject {
					put("sessionId", "chat-a")
					put(LOCAL_SESSION_RETAINED_IDS, buildJsonArray { add(JsonPrimitive("10")) })
					put(LOCAL_SESSION_REMOVED_IDS, buildJsonArray { add(JsonPrimitive("11")) })
				}
			val send =
				buildJsonObject {
					put("sessionId", "chat-a")
					put("content", "edited")
					put(LOCAL_OUTBOX_DEPENDENCY, "replace-edit")
				}

			assertTrue(
				db.enqueueChatEditAndResend(
					replacement,
					"replace-edit",
					setOf("stale-send"),
					send,
					"edited-send",
					mapOf("chat:edit-active:chat-a" to null, "chat:edit-draft:chat-a:11" to null),
				),
			)
			assertEquals(null, db.loadDraft("chat:edit-active:chat-a"))
			assertEquals(null, db.loadDraft("chat:edit-draft:chat-a:11"))
			val queued = db.pendingOutbox(now = Long.MAX_VALUE)
			assertEquals(listOf("session.replace", "chat.send"), queued.map(MirrorDb.OutboxItem::op))
			assertEquals("replace-edit", queued.last().payloadObject()[LOCAL_OUTBOX_DEPENDENCY]?.jsonPrimitive?.content)
			assertEquals(setOf("11"), db.chatHistoryProjections("chat-a").single().removedIds)

			db.outboxError("replace-edit", "rejected", retryable = false)
			assertTrue(db.discardOutbox("replace-edit"))
			assertTrue(db.pendingOutbox(now = Long.MAX_VALUE).isEmpty())
			assertTrue(db.failedOutbox().isEmpty())
			assertTrue(db.chatHistoryProjections("chat-a").isEmpty())
		}
	}

	@Test
	fun editedResendRollsBackEveryLocalChangeWhenEitherInsertFails() {
		MirrorDb(context).use { db ->
			db.saveDraft("chat:edit-active:chat-a", "11")
			assertTrue(db.enqueueOutbox("chat.send", buildJsonObject { put("content", "existing") }, "duplicate-send"))
			assertTrue(db.enqueueOutbox("chat.send", buildJsonObject { put("content", "stale") }, "stale-send"))
			val replacement =
				buildJsonObject {
					put("sessionId", "chat-a")
					put(LOCAL_SESSION_RETAINED_IDS, buildJsonArray { add(JsonPrimitive("10")) })
					put(LOCAL_SESSION_REMOVED_IDS, buildJsonArray { add(JsonPrimitive("11")) })
				}
			val send =
				buildJsonObject {
					put("sessionId", "chat-a")
					put("content", "edited")
					put(LOCAL_OUTBOX_DEPENDENCY, "replace-edit")
				}

			assertFalse(
				db.enqueueChatEditAndResend(
					replacement,
					"replace-edit",
					setOf("stale-send"),
					send,
					"duplicate-send",
					mapOf("chat:edit-active:chat-a" to null),
				),
			)
			assertEquals(listOf("duplicate-send", "stale-send"), db.pendingOutbox().map(MirrorDb.OutboxItem::idemKey))
			assertTrue(db.chatHistoryProjections("chat-a").isEmpty())
			assertEquals("11", db.loadDraft("chat:edit-active:chat-a"))
		}
	}

	@Test
	fun missingSessionRecoveryPreservesMessagesAndRetargetsTheQueuedConversation() {
		MirrorDb(context).use { db ->
			val first = buildJsonObject { put("content", "first"); put("sessionId", "deleted-session") }
			val second = buildJsonObject { put("content", "second"); put("sessionId", "deleted-session") }
			assertTrue(db.enqueueOutbox("chat.send", first, "failed-first"))
			assertTrue(db.enqueueOutbox("chat.send", second, "failed-second"))
			db.outboxError("failed-first", "session_not_found", retryable = false)
			db.outboxError("failed-second", "session_not_found", retryable = false)

			assertEquals("deleted-session", db.recoverOldestMissingChatSession("retry-first"))
			val recovery = db.pendingOutbox(now = Long.MAX_VALUE).single()
			assertEquals("retry-first", recovery.idemKey)
			assertEquals("deleted-session", recovery.payloadObject()[CHAT_RECOVERY_SESSION]?.jsonPrimitive?.content)
			assertEquals("second", db.failedOutbox().single().payloadObject()["content"]?.jsonPrimitive?.content)

			assertEquals(1, db.retargetChatWrites("deleted-session", "replacement-session", recovery.idemKey) { "retry-second" })
			db.outboxAcked(recovery.idemKey)
			val queued = db.pendingOutbox(now = Long.MAX_VALUE).single()
			assertEquals("retry-second", queued.idemKey)
			assertEquals("second", queued.payloadObject()["content"]?.jsonPrimitive?.content)
			assertEquals("replacement-session", queued.payloadObject()["sessionId"]?.jsonPrimitive?.content)
			assertTrue(db.failedOutbox().isEmpty())
		}
	}

	@Test
	fun upgradesThePreReleaseSchemaWithoutLosingRows() {
		context.openOrCreateDatabase(MirrorDb.NAME, Context.MODE_PRIVATE, null).use { legacy ->
			legacy.execSQL(
				"CREATE TABLE mirror (entity TEXT NOT NULL, rowkey TEXT NOT NULL, payload TEXT NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY(entity,rowkey))",
			)
			legacy.execSQL(
				"CREATE TABLE sync_state (entity TEXT PRIMARY KEY, kind TEXT NOT NULL, cursor_id INTEGER NOT NULL DEFAULT 0, cursor_del INTEGER NOT NULL DEFAULT 0, version TEXT)",
			)
			legacy.execSQL(
				"CREATE TABLE outbox (id INTEGER PRIMARY KEY AUTOINCREMENT, op TEXT NOT NULL, payload TEXT NOT NULL, idem_key TEXT NOT NULL UNIQUE, attempts INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, last_error TEXT)",
			)
			legacy.execSQL("INSERT INTO mirror VALUES ('todos','todos:1','{\"id\":1}',1)")
			legacy.version = 1
		}

		MirrorDb(context).use { upgraded ->
			assertNotNull(upgraded.rows("todos")["todos:1"])
			val columns = mutableSetOf<String>()
			upgraded.readableDatabase.rawQuery("PRAGMA table_info(outbox)", null).use {
				while (it.moveToNext()) columns += it.getString(it.getColumnIndexOrThrow("name"))
			}
			assertTrue("status" in columns)
			assertTrue("next_attempt_at" in columns)
			val syncColumns = mutableSetOf<String>()
			upgraded.readableDatabase.rawQuery("PRAGMA table_info(sync_state)", null).use {
				while (it.moveToNext()) syncColumns += it.getString(it.getColumnIndexOrThrow("name"))
			}
			assertTrue("cursor_upd" in syncColumns)
			assertTrue(upgraded.readableDatabase.rawQuery("SELECT name FROM sqlite_master WHERE name='drafts'", null).use { it.moveToFirst() })
			assertTrue(upgraded.readableDatabase.rawQuery("SELECT name FROM sqlite_master WHERE name='notification_delivery'", null).use { it.moveToFirst() })
			assertTrue(upgraded.readableDatabase.rawQuery("SELECT name FROM sqlite_master WHERE name='scheduled_reminders'", null).use { it.moveToFirst() })
			assertTrue(upgraded.readableDatabase.rawQuery("SELECT name FROM sqlite_master WHERE name='snoozed_reminders'", null).use { it.moveToFirst() })
			assertTrue(upgraded.readableDatabase.rawQuery("SELECT name FROM sqlite_master WHERE name='phone_notification_sources'", null).use { it.moveToFirst() })
			assertTrue(upgraded.readableDatabase.rawQuery("SELECT name FROM sqlite_master WHERE name='phone_notification_records'", null).use { it.moveToFirst() })
			assertTrue(upgraded.readableDatabase.rawQuery("SELECT name FROM sqlite_master WHERE name='phone_notification_command_delivery'", null).use { it.moveToFirst() })
			assertTrue(upgraded.readableDatabase.rawQuery("SELECT name FROM sqlite_master WHERE name='phone_device_command_delivery'", null).use { it.moveToFirst() })
			assertTrue(upgraded.readableDatabase.rawQuery("SELECT name FROM sqlite_master WHERE name='phone_context_observation_cache'", null).use { it.moveToFirst() })
			assertTrue(upgraded.readableDatabase.rawQuery("SELECT name FROM sqlite_master WHERE name='phone_context_place_pending'", null).use { it.moveToFirst() })
			assertTrue(upgraded.readableDatabase.rawQuery("SELECT name FROM sqlite_master WHERE name='phone_accessibility_runs'", null).use { it.moveToFirst() })
			assertTrue(upgraded.readableDatabase.rawQuery("SELECT name FROM sqlite_master WHERE name='phone_accessibility_audit'", null).use { it.moveToFirst() })
			assertTrue(upgraded.readableDatabase.rawQuery("SELECT name FROM sqlite_master WHERE name='phone_accessibility_reviews'", null).use { it.moveToFirst() })
			assertTrue(upgraded.readableDatabase.rawQuery("SELECT name FROM sqlite_master WHERE name='automation_event_queue'", null).use { it.moveToFirst() })
			assertTrue(upgraded.readableDatabase.rawQuery("SELECT name FROM sqlite_master WHERE name='automation_event_source_state'", null).use { it.moveToFirst() })
			assertTrue(upgraded.readableDatabase.rawQuery("SELECT name FROM sqlite_master WHERE name='local_entity_refs'", null).use { it.moveToFirst() })
			assertTrue(upgraded.readableDatabase.rawQuery("SELECT name FROM sqlite_master WHERE name='local_rpc_entity_refs'", null).use { it.moveToFirst() })
			assertTrue(upgraded.readableDatabase.rawQuery("SELECT name FROM sqlite_master WHERE name='chat_history_projections'", null).use { it.moveToFirst() })
			assertTrue(
				upgraded.readableDatabase.rawQuery("PRAGMA table_info(automation_event_queue)", null).use { cursor ->
					val name = cursor.getColumnIndexOrThrow("name")
					generateSequence { if (cursor.moveToNext()) cursor.getString(name) else null }.any { it == "subject" }
				},
			)
		}
	}

	@Test
	fun v29ContactMigrationPreservesThePublishedSetBeforeDroppingPayloads() {
		context.getSharedPreferences("phone_contact_access", Context.MODE_PRIVATE).edit().putString("mode", "selected").commit()
		lateinit var contactId: String
		MirrorDb(context).use { current ->
			contactId = current.phoneContactId("content://contacts/lookup/legacy/1", providerIdentity = "legacy", now = 100)
			current.writableDatabase.execSQL(
				"CREATE TABLE phone_contact_cache (contact_id TEXT PRIMARY KEY, payload TEXT NOT NULL, source_updated_at INTEGER NOT NULL, observed_at INTEGER NOT NULL)",
			)
			current.writableDatabase.execSQL(
				"INSERT INTO phone_contact_cache(contact_id, payload, source_updated_at, observed_at) VALUES (?, '{}', 90, 100)",
				arrayOf(contactId),
			)
			current.writableDatabase.version = 28
		}

		MirrorDb(context).use { upgraded ->
			val state = upgraded.phoneContactProviderStates().single { it.contactId == contactId }
			assertTrue(state.included)
			assertEquals(listOf(contactId), upgraded.phoneContactSelectedReferences().map { it.contactId })
			assertFalse(upgraded.readableDatabase.rawQuery("SELECT 1 FROM sqlite_master WHERE name='phone_contact_cache'", null).use { it.moveToFirst() })
		}
	}

	@Test
	fun discardingAContactDeltaForcesAFullReconciliation() {
		val preferences = context.getSharedPreferences("phone_contact_access", Context.MODE_PRIVATE)
		preferences.edit().putBoolean("force_full_reconciliation", false).commit()
		MirrorDb(context).use { db ->
			val contactId = db.phoneContactId("content://contacts/lookup/discard/1", providerIdentity = "discard", now = 100)
			val payload =
				buildJsonObject {
					put("id", contactId)
					put("schemaVersion", 1)
					put("providerFingerprint", "a".repeat(64))
					put("displayName", "Discarded Ada")
					put("sourceUpdatedAt", 90)
					put("observedAt", 100)
				}.toString()
			assertTrue(db.enqueuePhoneContactChanges(listOf(MirrorDb.PhoneContactSnapshotRecord(contactId, payload, 90, 100)), emptyList(), now = 100))
			val write = db.pendingOutbox(now = Long.MAX_VALUE).single()
			db.outboxError(write.idemKey, "terminal", retryable = false, now = 101)
			assertTrue(db.discardOutbox(write.idemKey))
			assertTrue(preferences.getBoolean("force_full_reconciliation", false))
		}
	}

	@Test
	fun terminalContactDeltaFailureForcesAFullReconciliationWithoutManualDiscard() {
		val preferences = context.getSharedPreferences("phone_contact_access", Context.MODE_PRIVATE)
		preferences.edit().putBoolean("force_full_reconciliation", false).commit()
		MirrorDb(context).use { db ->
			val contactId = db.phoneContactId("content://contacts/lookup/rejected/1", providerIdentity = "rejected", now = 100)
			val payload =
				buildJsonObject {
					put("id", contactId)
					put("schemaVersion", 1)
					put("providerFingerprint", "a".repeat(64))
					put("displayName", "Rejected Ada")
					put("sourceUpdatedAt", 90)
					put("observedAt", 100)
				}.toString()
			assertTrue(db.enqueuePhoneContactChanges(listOf(MirrorDb.PhoneContactSnapshotRecord(contactId, payload, 90, 100)), emptyList(), now = 100))
			val write = db.pendingOutbox(now = Long.MAX_VALUE).single()

			db.outboxError(write.idemKey, "contact_change_conflict", retryable = false, now = 101)

			assertTrue(preferences.getBoolean("force_full_reconciliation", false))
		}
	}

	@Test
	fun retryingARejectedContactWriteRebuildsInsteadOfReplayingItsIdempotencyKey() {
		val preferences = context.getSharedPreferences("phone_contact_access", Context.MODE_PRIVATE)
		preferences.edit().putBoolean("force_full_reconciliation", false).commit()
		MirrorDb(context).use { db ->
			assertTrue(
				db.enqueueOutbox(
					"phone.contact.changes",
					buildJsonObject { put("upserts", buildJsonArray { }); put("removals", buildJsonArray { }) },
					"rejected-contact-change",
				),
			)
			db.outboxError("rejected-contact-change", "contact_change_conflict", retryable = false, now = 101)

			assertEquals(1, db.retryFailedPhoneContactOutbox())

			assertNull(db.outboxItem("rejected-contact-change"))
			assertTrue(preferences.getBoolean("force_full_reconciliation", false))
		}
	}

	@Test
	fun terminalContactSnapshotFailureAlsoForcesAFullReconciliation() {
		val preferences = context.getSharedPreferences("phone_contact_access", Context.MODE_PRIVATE)
		preferences.edit().putBoolean("force_full_reconciliation", false).commit()
		MirrorDb(context).use { db ->
			assertTrue(
				db.enqueueOutbox(
					"phone.contact.batch",
					buildJsonObject { put("scanId", "00000000-0000-4000-8000-000000000031") },
					"rejected-contact-batch",
				),
			)

			db.outboxError("rejected-contact-batch", "contact_batch_too_large", retryable = false, now = 101)

			assertTrue(preferences.getBoolean("force_full_reconciliation", false))
		}
	}

	@Test
	fun upgradeReplaysLogTombstonesWithoutResettingAppendOrUpdateCursors() {
		MirrorDb(context).use { current ->
			current.setSyncState("messages", "log", cursorId = 9_000, cursorDel = 8_000, version = null, cursorUpd = 7_000)
			current.setSyncState("runs", "log", cursorId = 600, cursorDel = 500, version = null)
			current.writableDatabase.version = 16
		}

		MirrorDb(context).use { upgraded ->
			assertEquals(MirrorDb.SyncState("log", 9_000, 0, null, 7_000), upgraded.getSyncState("messages"))
			assertEquals(MirrorDb.SyncState("log", 600, 0, null, 0), upgraded.getSyncState("runs"))
		}
	}

	@Test
	fun upgradeRepairsRejectedLegacyNotificationAcknowledgementKeys() {
		val legacyKey = "notification-ack-batch-${"a".repeat(64)}"
		val payload = buildJsonObject {
			put("ids", buildJsonArray { add(JsonPrimitive(42)) })
		}
		MirrorDb(context).use { current ->
			assertTrue(current.enqueueOutbox("notification.ack", payload, legacyKey))
			current.outboxError(legacyKey, "invalid_idem_key", retryable = false)
			current.writableDatabase.version = 17
		}

		MirrorDb(context).use { upgraded ->
			val repaired = upgraded.pendingOutbox(now = Long.MAX_VALUE).single()
			assertEquals(64, repaired.idemKey.length)
			assertEquals(legacyKey.take(64), repaired.idemKey)
			assertEquals(payload, repaired.payloadObject())
			assertEquals(0, repaired.attempts)
			assertTrue(repaired.retryable)
			assertTrue(upgraded.failedOutbox().isEmpty())
		}
	}
}
