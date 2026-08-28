package clara.app.system.notifications

import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.os.Bundle
import androidx.core.app.RemoteInput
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

	@Test
	fun rejectedInlineReplyKeepsItsNotificationAndReportsRecovery() {
		val persistence = FakeNotificationActionPersistence(replyAccepted = false)
		val feedback = RecordingNotificationActionFeedback()
		val receiver = NotificationActionReceiver().also { it.persistence = persistence; it.feedback = feedback }
		val intent =
			Intent(context, NotificationActionReceiver::class.java).apply {
				action = ClaraNotifications.ACTION_INLINE_REPLY
				putExtra(ClaraNotifications.EXTRA_SESSION_ID, "session-7")
				putExtra(ClaraNotifications.EXTRA_NOTIFICATION_ID, 41L)
				putExtra(ClaraNotifications.EXTRA_NOTIFICATION_KIND, "chat")
			}
		RemoteInput.addResultsToIntent(
			arrayOf(RemoteInput.Builder(ClaraNotifications.REMOTE_INPUT_REPLY).build()),
			intent,
			Bundle().apply { putCharSequence(ClaraNotifications.REMOTE_INPUT_REPLY, "Please retry this") },
		)

		receiver.onReceive(context, intent)

		assertEquals(listOf("session-7" to "Please retry this"), persistence.replies)
		assertTrue(feedback.remoteCancellations.isEmpty())
		assertTrue(feedback.syncs == 0)
		assertEquals(NotificationActionReceiver.PROBLEM_REPLY, feedback.problems.single().first)
	}

	@Test
	fun rejectedTodoCompletionAndSnoozeKeepTheReminderVisible() {
		val persistence =
			FakeNotificationActionPersistence(
				todoResult = TodoCompletionResult.STORAGE_FAILED,
				snoozeAccepted = false,
			)
		val feedback = RecordingNotificationActionFeedback()
		val receiver = NotificationActionReceiver().also { it.persistence = persistence; it.feedback = feedback }

		receiver.onReceive(context, actionIntent(NotificationActionReceiver.ACTION_TODO_DONE))
		receiver.onReceive(context, actionIntent(NotificationActionReceiver.ACTION_SNOOZE))

		assertTrue(feedback.reminderCancellations.isEmpty())
		assertTrue(feedback.syncs == 0)
		assertEquals(
			setOf(NotificationActionReceiver.PROBLEM_TODO, NotificationActionReceiver.PROBLEM_SNOOZE),
			feedback.problems.map { it.first }.toSet(),
		)
	}

	@Test
	fun blockedTodoActionExplainsTheDependencyWithoutCancelling() {
		val persistence = FakeNotificationActionPersistence(todoResult = TodoCompletionResult.BLOCKED)
		val feedback = RecordingNotificationActionFeedback()
		val receiver = NotificationActionReceiver().also { it.persistence = persistence; it.feedback = feedback }

		receiver.onReceive(context, actionIntent(NotificationActionReceiver.ACTION_TODO_DONE))

		assertTrue(feedback.reminderCancellations.isEmpty())
		assertTrue(feedback.syncs == 0)
		assertEquals(NotificationActionReceiver.PROBLEM_TODO, feedback.problems.single().first)
		assertEquals("TODOS", feedback.problems.single().second)
	}

	@Test
	fun acceptedNotificationActionsCancelOnlyAfterPersistence() {
		val persistence = FakeNotificationActionPersistence()
		val feedback = RecordingNotificationActionFeedback()
		val receiver = NotificationActionReceiver().also { it.persistence = persistence; it.feedback = feedback }
		val reply =
			Intent(context, NotificationActionReceiver::class.java).apply {
				action = ClaraNotifications.ACTION_INLINE_REPLY
				putExtra(ClaraNotifications.EXTRA_SESSION_ID, "session-9")
				putExtra(ClaraNotifications.EXTRA_NOTIFICATION_ID, 42L)
				putExtra(ClaraNotifications.EXTRA_NOTIFICATION_KIND, "chat")
			}
		RemoteInput.addResultsToIntent(
			arrayOf(RemoteInput.Builder(ClaraNotifications.REMOTE_INPUT_REPLY).build()),
			reply,
			Bundle().apply { putCharSequence(ClaraNotifications.REMOTE_INPUT_REPLY, "Stored reply") },
		)

		receiver.onReceive(context, reply)
		receiver.onReceive(context, actionIntent(NotificationActionReceiver.ACTION_TODO_DONE))
		receiver.onReceive(context, actionIntent(NotificationActionReceiver.ACTION_SNOOZE))

		assertEquals(listOf(42L to "chat"), feedback.remoteCancellations)
		assertEquals(2, feedback.reminderCancellations.size)
		assertEquals(2, feedback.syncs)
		assertEquals(
			setOf(
				NotificationActionReceiver.PROBLEM_REPLY,
				NotificationActionReceiver.PROBLEM_TODO,
				NotificationActionReceiver.PROBLEM_SNOOZE,
			),
			feedback.clearedProblems.toSet(),
		)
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

private class FakeNotificationActionPersistence(
	private val replyAccepted: Boolean = true,
	private val todoResult: TodoCompletionResult = TodoCompletionResult.QUEUED,
	private val snoozeAccepted: Boolean = true,
) : NotificationActionPersistence {
	val replies = mutableListOf<Pair<String, String>>()

	override fun enqueueReply(context: Context, sessionId: String, reply: String): Boolean {
		replies += sessionId to reply
		return replyAccepted
	}

	override fun completeTodo(context: Context, reminder: ReminderSpec): TodoCompletionResult = todoResult

	override fun snooze(context: Context, reminder: ReminderSpec): Boolean = snoozeAccepted
}

private class RecordingNotificationActionFeedback : NotificationActionFeedback {
	val remoteCancellations = mutableListOf<Pair<Long, String>>()
	val reminderCancellations = mutableListOf<ReminderSpec>()
	val problems = mutableListOf<Pair<String, String>>()
	val clearedProblems = mutableListOf<String>()
	var syncs = 0

	override fun cancelRemote(context: Context, notificationId: Long, kind: String) {
		remoteCancellations += notificationId to kind
	}

	override fun cancelReminder(context: Context, reminder: ReminderSpec) {
		reminderCancellations += reminder
	}

	override fun problem(context: Context, key: String, title: String, body: String, destination: String) {
		problems += key to destination
	}

	override fun clearProblem(context: Context, key: String) {
		clearedProblems += key
	}

	override fun sync(context: Context) {
		syncs += 1
	}
}
