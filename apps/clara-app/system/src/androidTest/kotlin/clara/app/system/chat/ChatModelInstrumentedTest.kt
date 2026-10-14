package clara.app.system.chat

import android.content.Context
import android.content.Intent
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import clara.app.system.service.DataSyncService
import clara.app.system.service.ChatWriteAck
import clara.app.system.service.ClaraBackgroundSync
import clara.app.system.sync.MirrorDb
import clara.app.system.sync.LOCAL_SESSION_REMOVED_IDS
import clara.app.system.sync.LOCAL_SESSION_RETAINED_IDS
import clara.app.system.sync.LOCAL_OUTBOX_DEPENDENCY
import clara.app.system.sync.OfflineWirePayload
import clara.app.system.sync.resolveOfflineWirePayload
import clara.app.system.sync.payloadObject
import clara.app.system.sync.CHAT_LOCAL_CREATED_AT
import clara.app.system.sync.CHAT_LOCAL_ORDER_AFTER_ID
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import kotlinx.coroutines.runBlocking
import org.junit.After
import org.junit.Assert.assertFalse
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class ChatModelInstrumentedTest {
	private lateinit var context: Context

	@Before
	fun reset() {
		context = ApplicationProvider.getApplicationContext()
		stopSyncBeforeDatabaseReset()
		context.deleteDatabase(MirrorDb.NAME)
		context.getSharedPreferences("chat", Context.MODE_PRIVATE).edit().clear().commit()
	}

	@After
	fun clean() {
		stopSyncBeforeDatabaseReset()
		context.deleteDatabase(MirrorDb.NAME)
		context.getSharedPreferences("chat", Context.MODE_PRIVATE).edit().clear().commit()
	}

	private fun stopSyncBeforeDatabaseReset() {
		ClaraBackgroundSync.cancel(context)
		context.stopService(Intent(context, DataSyncService::class.java))
		val deadline = System.currentTimeMillis() + 5_000
		while (DataSyncService.INSTANCE != null && System.currentTimeMillis() < deadline) Thread.sleep(25)
		check(DataSyncService.INSTANCE == null) { "Live sync service did not stop before the chat fixture reset" }
	}

	@Test
	fun invalidatedBoxSessionClearsTheLiveAndPersistedSelection() = runBlocking {
		ChatModel(context).use { model ->
			model.setActiveSession("deleted-session")
			val detach = model.attach()
			try {
				assertTrue(context.getSharedPreferences("chat", Context.MODE_PRIVATE).contains("active_session"))
				DataSyncService.notifyChatSessionInvalidated()
				assertNull(model.activeSessionId)
				assertFalse(context.getSharedPreferences("chat", Context.MODE_PRIVATE).contains("active_session"))
			} finally {
				detach()
			}
		}
	}

	@Test
	fun newChatSelectionIsCommittedAcrossProcessRecreation() = runBlocking {
		ChatModel(context).use { model ->
			assertTrue(model.setActiveSession("previous-session"))
			assertTrue(model.newChat())
			assertNull(model.activeSessionId)
		}

		ChatModel(context).use { restored -> assertNull(restored.activeSessionId) }
	}

	@Test
	fun acknowledgedSessionIsCommittedBeforeTheLiveModelChanges() = runBlocking {
		ChatModel(context).use { model ->
			val detach = model.attach()
			try {
				DataSyncService.notifyChatAck(ChatWriteAck("chat-ack-1", "assigned-session", "run-1", 12, 13))
				assertEquals("assigned-session", model.activeSessionId)
				assertEquals(
					"assigned-session",
					context.getSharedPreferences(CHAT_PREFERENCES_NAME, Context.MODE_PRIVATE)
						.getString(CHAT_ACTIVE_SESSION_KEY, null),
				)
			} finally {
				detach()
			}
		}

		ChatModel(context).use { restored -> assertEquals("assigned-session", restored.activeSessionId) }
	}

	@Test
	fun pendingMessageSurvivesModelAndProcessRecreation() = runBlocking {
		val originalId =
			ChatModel(context).use { model ->
				model.setActiveSession("offline-session")
				assertTrue(model.send("Keep this while Clara is offline"))
				model.messages().single().id
			}

		ChatModel(context).use { restored ->
			assertEquals("offline-session", restored.activeSessionId)
			val message = restored.messages().single()
			assertTrue(message.pending)
			assertEquals(ChatDelivery.SENDING, message.delivery)
			assertEquals("Keep this while Clara is offline", message.content)
			assertEquals(originalId, message.id)
			assertTrue(message.id.startsWith("p-chat-"))
		}
	}

	@Test
	fun queuedSendAtomicallyClearsEveryComposerFieldAcrossRecreation() = runBlocking {
		val image = ChatPart.Image("asset-1", "reference.png", "image/png", "Reference")
		val external = ChatPart.ExternalContext("android_share", "Shared page", uri = "https://example.test", text = "Context", capturedAt = 10)
		ChatModel(context).use { model ->
			model.setActiveSession("offline-session")
			assertTrue(model.updateComposerDraft("Keep until queued", listOf(image), "research", listOf(external)))
			assertTrue(model.send("Keep until queued", listOf(image), "research", listOf(external)))
			assertEquals("", model.draft())
			assertTrue(model.draftImages().isEmpty())
			assertTrue(model.draftExternalContexts().isEmpty())
			assertNull(model.selectedSkillId())
		}

		ChatModel(context).use { restored ->
			assertEquals("", restored.draft())
			assertTrue(restored.draftImages().isEmpty())
			assertTrue(restored.draftExternalContexts().isEmpty())
			assertNull(restored.selectedSkillId())
			val pending = restored.messages().single()
			assertEquals("Keep until queued", pending.content)
			assertEquals(listOf("asset-1"), pending.parts.filterIsInstance<ChatPart.Image>().map(ChatPart.Image::assetId))
		}
	}

	@Test
	fun queuedSendAtomicallyCommitsRelatedSurfaceDraftAcrossRecreation() = runBlocking {
		val assistantKey = "assistant-session"
		MirrorDb(context).use { db -> assertTrue(db.replaceDrafts(mapOf(assistantKey to "unsent overlay prompt"))) }

		ChatModel(context).use { model ->
			model.setActiveSession("offline-session")
			assertTrue(
				model.send(
					"Queue from overlay",
					relatedDraftUpdates = mapOf(assistantKey to "started overlay conversation"),
				),
			)
		}

		MirrorDb(context).use { reopened ->
			assertEquals("started overlay conversation", reopened.loadDraft(assistantKey))
			assertEquals("Queue from overlay", reopened.outboxForOperations(setOf("chat.send")).single().payloadObject()["content"]?.jsonPrimitive?.content)
		}
	}

	@Test
	fun queuedSteerClearsItsContentButRetainsTheNextMessageSkill() = runBlocking {
		ChatModel(context).use { model ->
			model.setActiveSession("offline-session")
			assertTrue(model.updateComposerDraft("Direction", emptyList(), "research", emptyList()))
			assertTrue(model.steer("Direction"))
			assertEquals("", model.draft())
			assertEquals("research", model.selectedSkillId())
		}

		ChatModel(context).use { restored ->
			assertEquals("", restored.draft())
			assertEquals("research", restored.selectedSkillId())
			assertEquals("Direction", restored.messages().single().content)
		}
	}

	@Test
	fun queuedSteerSurvivesModelAndProcessRecreationAsTranscriptMessage() = runBlocking {
		MirrorDb(context).use { db ->
			assertTrue(
				db.enqueueOutbox(
					"chat.steer",
					buildJsonObject {
						put("sessionId", "offline-session")
						put("content", "Change direction")
						put(CHAT_LOCAL_CREATED_AT, 123)
						put(CHAT_LOCAL_ORDER_AFTER_ID, 9)
					},
					"steer-offline",
				),
			)
		}

		ChatModel(context).use { model ->
			model.setActiveSession("offline-session")
			val steer = model.messages().single()
			assertEquals("Change direction", steer.content)
			assertEquals(123, steer.createdAt)
			assertEquals(9L, steer.orderAfterId)
			assertEquals(ChatDelivery.SENDING, steer.delivery)
		}

		ChatModel(context).use { restored ->
			val steer = restored.messages().single()
			assertEquals("Change direction", steer.content)
			assertEquals("steer-offline", steer.idemKey)
			assertTrue(steer.pending)
		}
	}

	@Test
	fun editedHistoryProjectionSurvivesModelAndProcessRecreation() = runBlocking {
		MirrorDb(context).use { db ->
			db.replaceRows(
				"messages",
				mapOf(
					"messages:10" to """{"id":10,"session_id":"offline-session","role":"user","content":"Keep","created_at":10}""",
					"messages:11" to """{"id":11,"session_id":"offline-session","role":"assistant","content":"Replace","created_at":11}""",
					"messages:12" to """{"id":12,"session_id":"offline-session","role":"user","content":"Remove","created_at":12}""",
				),
			)
		}

		ChatModel(context).use { model ->
			model.setActiveSession("offline-session")
			assertTrue(model.revertTo("11"))
			assertEquals(listOf("10", "11"), model.messages().map(ChatMsg::id))
		}

		ChatModel(context).use { restored ->
			assertEquals("offline-session", restored.activeSessionId)
			assertEquals(listOf("10", "11"), restored.messages().map(ChatMsg::id))
		}

		MirrorDb(context).use { db ->
			val queued = db.outboxForOperations(setOf("session.replace")).single().payloadObject()
			assertEquals(listOf("10", "11"), (queued[LOCAL_SESSION_RETAINED_IDS] as kotlinx.serialization.json.JsonArray).map { it.jsonPrimitive.content })
			assertEquals(listOf("12"), (queued[LOCAL_SESSION_REMOVED_IDS] as kotlinx.serialization.json.JsonArray).map { it.jsonPrimitive.content })
			val wire = resolveOfflineWirePayload("session.replace", queued, remoteIdFor = { _, _ -> null })
			assertNull((wire as OfflineWirePayload.Ready).payload[LOCAL_SESSION_RETAINED_IDS])
			assertNull(wire.payload[LOCAL_SESSION_REMOVED_IDS])
		}
	}

	@Test
	fun editAndResendAtomicallyReplacesHistoryAndItsPendingTailAcrossRecreation() = runBlocking {
		MirrorDb(context).use { db ->
			db.replaceRows(
				"messages",
				mapOf(
					"messages:10" to """{"id":10,"session_id":"offline-session","role":"user","content":"Keep","created_at":10}""",
					"messages:11" to """{"id":11,"session_id":"offline-session","role":"user","content":"Original","created_at":11}""",
					"messages:12" to """{"id":12,"session_id":"offline-session","role":"assistant","content":"Old reply","created_at":12}""",
				),
			)
		}

		ChatModel(context).use { model ->
			model.setActiveSession("offline-session")
			assertTrue(model.send("Pending tail"))
			assertTrue(model.editAndResend("11", "Edited question"))
			assertEquals(listOf("Keep", "Edited question"), model.messages().map(ChatMsg::content))
		}

		val replacementKey = MirrorDb(context).use { db ->
			val queued = db.pendingOutbox(now = Long.MAX_VALUE)
			assertEquals(listOf("session.replace", "chat.send"), queued.map(MirrorDb.OutboxItem::op))
			assertEquals(queued.first().idemKey, queued.last().payloadObject()[LOCAL_OUTBOX_DEPENDENCY]?.jsonPrimitive?.content)
			assertEquals("Edited question", queued.last().payloadObject()["content"]?.jsonPrimitive?.content)
			queued.first().idemKey
		}

		ChatModel(context).use { restored ->
			assertEquals("offline-session", restored.activeSessionId)
			assertEquals(listOf("Keep", "Edited question"), restored.messages().map(ChatMsg::content))
			MirrorDb(context).use { db -> db.outboxError(replacementKey, "server rejected replacement", retryable = false) }
			val failed = restored.messages().last()
			assertEquals(ChatDelivery.FAILED, failed.delivery)
			assertEquals("Could not update the earlier chat history: server rejected replacement", failed.deliveryError)
			assertTrue(restored.retryDelivery(failed.id))
			assertEquals(ChatDelivery.SENDING, restored.messages().last().delivery)
		}
	}

	@Test
	fun clearHistoryProjectionSurvivesFailureAcknowledgementAndProcessDeath() = runBlocking {
		val payload =
			buildJsonObject {
				put("sessionId", "offline-session")
				put(
					LOCAL_SESSION_REMOVED_IDS,
					kotlinx.serialization.json.buildJsonArray {
						add(kotlinx.serialization.json.JsonPrimitive("10"))
						add(kotlinx.serialization.json.JsonPrimitive("11"))
					},
				)
			}
		MirrorDb(context).use { db ->
			db.replaceRows(
				"messages",
				mapOf(
					"messages:10" to """{"id":10,"session_id":"offline-session","role":"user","content":"Old","created_at":10}""",
					"messages:11" to """{"id":11,"session_id":"offline-session","role":"assistant","content":"Reply","created_at":11}""",
				),
			)
			assertTrue(db.enqueueOutbox("session.clear", payload, "clear-history"))
			assertEquals(1, db.chatHistoryProjections("offline-session").size)
		}

		ChatModel(context).use { model ->
			model.setActiveSession("offline-session")
			assertTrue(model.messages().isEmpty())
		}
		MirrorDb(context).use { db -> db.outboxError("clear-history", "rejected", retryable = false) }
		ChatModel(context).use { restored ->
			assertEquals("offline-session", restored.activeSessionId)
			assertTrue(restored.messages().isEmpty())
		}
		MirrorDb(context).use { db ->
			assertTrue(db.retryOutbox("clear-history"))
			assertTrue(db.prepareOutboxAcknowledgement("session.clear", "clear-history", null, now = 100))
			db.completeOutboxAcknowledgement("session.clear", "clear-history")
			assertTrue(db.outboxForOperations(setOf("session.clear")).isEmpty())
			assertEquals(100L, db.chatHistoryProjections("offline-session").single().ackedAt)
		}
		ChatModel(context).use { acknowledged ->
			assertTrue(acknowledged.messages().isEmpty())
		}
		MirrorDb(context).use { db -> db.replaceRows("messages", emptyMap()) }
		ChatModel(context).use { converged ->
			assertTrue(converged.messages().isEmpty())
		}
		MirrorDb(context).use { db -> assertTrue(db.chatHistoryProjections("offline-session").isEmpty()) }
	}

	@Test
	fun deliberatelyDiscardingFailedClearHistoryRestoresTheMirroredTranscript() = runBlocking {
		MirrorDb(context).use { db ->
			db.replaceRows(
				"messages",
				mapOf("messages:10" to """{"id":10,"session_id":"offline-session","role":"user","content":"Restore me","created_at":10}"""),
			)
			val payload =
				buildJsonObject {
					put("sessionId", "offline-session")
					put(
						LOCAL_SESSION_REMOVED_IDS,
						kotlinx.serialization.json.buildJsonArray { add(kotlinx.serialization.json.JsonPrimitive("10")) },
					)
				}
			assertTrue(db.enqueueOutbox("session.clear", payload, "discard-clear"))
			db.outboxError("discard-clear", "rejected", retryable = false)
		}
		ChatModel(context).use { hidden ->
			hidden.setActiveSession("offline-session")
			assertTrue(hidden.messages().isEmpty())
		}
		MirrorDb(context).use { db ->
			assertTrue(db.discardOutbox("discard-clear"))
			assertTrue(db.chatHistoryProjections("offline-session").isEmpty())
		}
		ChatModel(context).use { restored -> assertEquals(listOf("10"), restored.messages().map(ChatMsg::id)) }
	}

	@Test
	fun outgoingMessageTracksSendingFailureRetryAndDelivery() = runBlocking {
		ChatModel(context).use { model ->
			assertTrue(model.send("Are you there?"))
			val sending = model.messages().single()
			assertTrue(sending.pending)
			assertEquals(ChatDelivery.SENDING, sending.delivery)

			MirrorDb(context).use { db ->
				db.outboxError(checkNotNull(sending.idemKey), "rejected", retryable = false)
			}
			val failed = model.messages().single()
			assertEquals(ChatDelivery.FAILED, failed.delivery)
			assertEquals("rejected", failed.deliveryError)
			assertTrue(model.retryDelivery(failed.id))
			assertEquals(ChatDelivery.SENDING, model.messages().single().delivery)

			MirrorDb(context).use { db -> db.outboxAcked(checkNotNull(sending.idemKey)) }
			assertEquals(ChatDelivery.DELIVERED, model.messages().single().delivery)
		}
	}

	@Test
	fun outgoingMessageCapturesItsCanonicalTranscriptAnchor() = runBlocking {
		MirrorDb(context).use { db ->
			db.replaceRows(
				"messages",
				mapOf(
					"messages:18" to
						"""{"id":18,"session_id":"s1","role":"assistant","content":"Earlier","created_at":1000}""",
				),
			)
		}

		ChatModel(context).use { model ->
			model.setActiveSession("s1")
			assertTrue(model.send("Follow up"))

			val pending = model.messages().single { it.pending }
			assertTrue(pending.orderAnchorKnown)
			assertEquals(18L, pending.orderAfterId)
			assertEquals(listOf("18", pending.id), model.messages().map { it.id })
		}
	}
}
