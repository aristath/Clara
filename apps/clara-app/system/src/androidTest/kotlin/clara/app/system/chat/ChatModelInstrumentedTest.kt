package clara.app.system.chat

import android.content.Context
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import clara.app.system.service.DataSyncService
import clara.app.system.sync.MirrorDb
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
		context.deleteDatabase(MirrorDb.NAME)
		context.getSharedPreferences("chat", Context.MODE_PRIVATE).edit().clear().commit()
	}

	@After
	fun clean() {
		context.deleteDatabase(MirrorDb.NAME)
		context.getSharedPreferences("chat", Context.MODE_PRIVATE).edit().clear().commit()
	}

	@Test
	fun invalidatedBoxSessionClearsTheLiveAndPersistedSelection() {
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
	fun outgoingMessageTracksSendingFailureRetryAndDelivery() {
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
	fun outgoingMessageCapturesItsCanonicalTranscriptAnchor() {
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
