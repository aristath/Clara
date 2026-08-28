package clara.app.system.notifications

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import androidx.core.app.NotificationManagerCompat
import androidx.core.app.RemoteInput
import clara.app.system.service.ClaraBackgroundSync
import clara.app.system.device.PhoneDeviceCommands
import clara.app.system.sync.MirrorDb
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import java.util.UUID

class NotificationActionReceiver : BroadcastReceiver() {
	internal var persistence: NotificationActionPersistence = AndroidNotificationActionPersistence
	internal var feedback: NotificationActionFeedback = AndroidNotificationActionFeedback

	override fun onReceive(context: Context, intent: Intent) {
		when (intent.action) {
			ClaraNotifications.ACTION_INLINE_REPLY -> inlineReply(context, intent)
			PhoneNotificationCommands.ACTION_APPROVE -> phoneNotificationCommand(context, intent, approved = true)
			PhoneNotificationCommands.ACTION_DENY -> phoneNotificationCommand(context, intent, approved = false)
			PhoneDeviceCommands.ACTION_DENY -> phoneDeviceCommand(context, intent)
			ACTION_TODO_DONE -> todoDone(context, intent)
			ACTION_SNOOZE -> snooze(context, intent)
		}
	}

	private fun phoneDeviceCommand(
		context: Context,
		intent: Intent,
	) {
		val commandId = intent.getStringExtra(PhoneDeviceCommands.EXTRA_COMMAND_ID)?.trim().orEmpty()
		if (commandId.isNotEmpty()) PhoneDeviceCommands.deny(context, commandId)
	}

	private fun phoneNotificationCommand(
		context: Context,
		intent: Intent,
		approved: Boolean,
	) {
		val commandId = intent.getStringExtra(PhoneNotificationCommands.EXTRA_COMMAND_ID)?.trim().orEmpty()
		if (commandId.isNotEmpty()) PhoneNotificationCommands.handleDecision(context, commandId, approved)
	}

	private fun inlineReply(context: Context, intent: Intent) {
		val sessionId = intent.getStringExtra(ClaraNotifications.EXTRA_SESSION_ID)?.trim().orEmpty()
		val reply =
			RemoteInput
				.getResultsFromIntent(intent)
				?.getCharSequence(ClaraNotifications.REMOTE_INPUT_REPLY)
				?.toString()
				?.trim()
				.orEmpty()
		if (sessionId.isEmpty() || reply.isEmpty()) return
		val queued = runCatching { persistence.enqueueReply(context.applicationContext, sessionId, reply) }.getOrDefault(false)
		if (!queued) {
			feedback.problem(
				context,
				PROBLEM_REPLY,
				"Reply wasn’t saved",
				"This phone could not store your reply. The original Clara notification was kept; open Chat and try again.",
				"CHAT",
			)
			return
		}
		val notificationId = intent.getLongExtra(ClaraNotifications.EXTRA_NOTIFICATION_ID, -1)
		if (notificationId > 0) {
			val kind = intent.getStringExtra(ClaraNotifications.EXTRA_NOTIFICATION_KIND) ?: "chat"
			feedback.cancelRemote(context, notificationId, kind)
		}
		feedback.clearProblem(context, PROBLEM_REPLY)
		feedback.sync(context.applicationContext)
	}

	private fun todoDone(context: Context, intent: Intent) {
		val reminder = reminderFromIntent(intent) ?: return
		when (runCatching { persistence.completeTodo(context.applicationContext, reminder) }.getOrDefault(TodoCompletionResult.STORAGE_FAILED)) {
			TodoCompletionResult.BLOCKED -> {
				feedback.problem(
					context,
					PROBLEM_TODO,
					"Todo is still blocked",
					"Complete its unfinished dependencies before marking this todo done.",
					"TODOS",
				)
				return
			}
			TodoCompletionResult.STORAGE_FAILED -> {
				feedback.problem(
					context,
					PROBLEM_TODO,
					"Todo change wasn’t saved",
					"This phone could not store the completion. The reminder was kept; open Todos and try again.",
					"TODOS",
				)
				return
			}
			TodoCompletionResult.QUEUED -> Unit
		}
		feedback.cancelReminder(context, reminder)
		feedback.clearProblem(context, PROBLEM_TODO)
		feedback.sync(context.applicationContext)
	}

	private fun snooze(context: Context, intent: Intent) {
		val reminder = reminderFromIntent(intent) ?: return
		val stored = runCatching { persistence.snooze(context.applicationContext, reminder) }.getOrDefault(false)
		if (!stored) {
			feedback.problem(
				context,
				PROBLEM_SNOOZE,
				"Reminder wasn’t snoozed",
				"This phone could not save a new reminder time. The current reminder was kept; try again.",
				reminder.destination,
			)
			return
		}
		feedback.cancelReminder(context, reminder)
		feedback.clearProblem(context, PROBLEM_SNOOZE)
	}

	companion object {
		const val ACTION_TODO_DONE = "clara.app.action.TODO_DONE"
		const val ACTION_SNOOZE = "clara.app.action.SNOOZE_REMINDER"
		internal const val PROBLEM_REPLY = "notification-action-reply"
		internal const val PROBLEM_TODO = "notification-action-todo"
		internal const val PROBLEM_SNOOZE = "notification-action-snooze"
	}
}

internal enum class TodoCompletionResult { QUEUED, BLOCKED, STORAGE_FAILED }

internal interface NotificationActionPersistence {
	fun enqueueReply(context: Context, sessionId: String, reply: String): Boolean
	fun completeTodo(context: Context, reminder: ReminderSpec): TodoCompletionResult
	fun snooze(context: Context, reminder: ReminderSpec): Boolean
}

private object AndroidNotificationActionPersistence : NotificationActionPersistence {
	override fun enqueueReply(context: Context, sessionId: String, reply: String): Boolean =
		MirrorDb(context).use { db ->
			db.enqueueOutbox(
				"chat.send",
				buildJsonObject {
					put("sessionId", sessionId)
					put("content", reply)
				},
				"chat-${UUID.randomUUID()}",
			)
		}

	override fun completeTodo(context: Context, reminder: ReminderSpec): TodoCompletionResult =
		MirrorDb(context).use { db ->
			if (!todoCanComplete(db.projectedRows("todos").map(JsonObject::toString), reminder.entityId)) {
				return@use TodoCompletionResult.BLOCKED
			}
			if (
				db.enqueueOutbox(
					"todo.update",
					buildJsonObject {
						put("id", reminder.entityId)
						put("done", true)
					},
					"todo-done-${UUID.randomUUID()}",
				)
			) TodoCompletionResult.QUEUED else TodoCompletionResult.STORAGE_FAILED
		}

	override fun snooze(context: Context, reminder: ReminderSpec): Boolean =
		MirrorDb(context).use { db -> ReminderScheduler.snooze(context, db, reminder) }
}

internal interface NotificationActionFeedback {
	fun cancelRemote(context: Context, notificationId: Long, kind: String)
	fun cancelReminder(context: Context, reminder: ReminderSpec)
	fun problem(context: Context, key: String, title: String, body: String, destination: String)
	fun clearProblem(context: Context, key: String)
	fun sync(context: Context)
}

private object AndroidNotificationActionFeedback : NotificationActionFeedback {
	override fun cancelRemote(context: Context, notificationId: Long, kind: String) {
		NotificationManagerCompat.from(context).cancel("clara:$kind:$notificationId", stableNotificationId(notificationId))
	}

	override fun cancelReminder(context: Context, reminder: ReminderSpec) {
		NotificationManagerCompat.from(context).cancel("clara:reminder:${reminder.key}", stableReminderId(reminder.key))
	}

	override fun problem(context: Context, key: String, title: String, body: String, destination: String) {
		ClaraNotifications.postProblem(context, key, title, body, destination)
	}

	override fun clearProblem(context: Context, key: String) {
		ClaraNotifications.cancelProblem(context, key)
	}

	override fun sync(context: Context) {
		ClaraBackgroundSync.enqueueCatchUp(context)
	}
}
