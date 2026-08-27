package clara.app.system.notifications

import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import clara.app.system.service.ClaraBackgroundSync
import clara.app.system.sync.MirrorDb
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.boolean
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.long
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class NotificationActionReceiverInstrumentedTest {
	private val context = ApplicationProvider.getApplicationContext<Context>()

	@Before
	fun reset() {
		ClaraBackgroundSync.cancel(context)
		context.deleteDatabase(MirrorDb.NAME)
	}

	@After
	fun clean() {
		ClaraBackgroundSync.cancel(context)
		MirrorDb(context).use { db -> ReminderScheduler.reconcile(context, db, now = Long.MAX_VALUE, force = true) }
		context.deleteDatabase(MirrorDb.NAME)
	}

	@Test
	fun doneActionQueuesACompleteMutationDurablyWhileOffline() {
		seedTodos(todo(id = 8))

		NotificationActionReceiver().onReceive(context, actionIntent(NotificationActionReceiver.ACTION_TODO_DONE))

		MirrorDb(context).use { db ->
			val item = db.pendingOutbox(now = Long.MAX_VALUE).single()
			val payload = Json.parseToJsonElement(item.payload).jsonObject
			assertEquals("todo.update", item.op)
			assertEquals(8L, payload.getValue("id").jsonPrimitive.long)
			assertTrue(payload.getValue("done").jsonPrimitive.boolean)
		}
	}

	@Test
	fun doneActionRefusesBlockedAndArchivedTodos() {
		seedTodos(todo(id = 7), todo(id = 8, dependencies = "[7]"))
		NotificationActionReceiver().onReceive(context, actionIntent(NotificationActionReceiver.ACTION_TODO_DONE))
		MirrorDb(context).use { assertTrue(it.pendingOutbox(now = Long.MAX_VALUE).isEmpty()) }

		seedTodos(todo(id = 8, archivedAt = "123"))
		NotificationActionReceiver().onReceive(context, actionIntent(NotificationActionReceiver.ACTION_TODO_DONE))
		MirrorDb(context).use { assertTrue(it.pendingOutbox(now = Long.MAX_VALUE).isEmpty()) }
	}

	@Test
	fun snoozeActionPersistsAndSchedulesTheReminder() {
		val before = System.currentTimeMillis()
		NotificationActionReceiver().onReceive(context, actionIntent(NotificationActionReceiver.ACTION_SNOOZE))
		val after = System.currentTimeMillis()

		MirrorDb(context).use { db ->
			val stored = db.snoozedReminders().getValue("snooze:todo:8")
			assertTrue(stored.first in (before + 10 * 60_000L)..(after + 10 * 60_000L))
			assertEquals(reminder().copy(key = "stored", triggerAt = 0), parseStoredReminder(stored.second))
			val scheduled = reminder().copy(key = "snooze:todo:8", triggerAt = stored.first)
			assertNotNull(
				ReminderScheduler.pendingIntent(
					context,
					scheduled,
					PendingIntent.FLAG_NO_CREATE or PendingIntent.FLAG_IMMUTABLE,
				),
			)
		}
	}

	private fun seedTodos(vararg rows: String) {
		MirrorDb(context).use { db ->
			db.replaceRows(
				"todos",
				rows.associateBy { row -> "todos:${Json.parseToJsonElement(row).jsonObject.getValue("id")}" },
			)
		}
	}

	private fun actionIntent(action: String): Intent =
		Intent(context, NotificationActionReceiver::class.java).apply {
			this.action = action
			putReminderExtras(this, reminder())
		}

	private fun reminder(): ReminderSpec =
		ReminderSpec(
			key = "todo:8",
			type = "todo",
			entityId = 8,
			title = "Call the garage",
			body = "Due now",
			triggerAt = 1_000,
			destination = "TODOS",
		)

	private fun todo(
		id: Long,
		dependencies: String = "[]",
		archivedAt: String = "null",
	): String =
		"""{"id":$id,"title":"Todo $id","done":false,"archived_at":$archivedAt,"dependency_ids":$dependencies}"""
}
