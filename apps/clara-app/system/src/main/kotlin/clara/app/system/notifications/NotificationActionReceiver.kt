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
		MirrorDb(context.applicationContext).use { db ->
			db.enqueueOutbox(
				"chat.send",
				buildJsonObject {
					put("sessionId", sessionId)
					put("content", reply)
				},
				"chat-${UUID.randomUUID()}",
			)
		}
		val notificationId = intent.getLongExtra(ClaraNotifications.EXTRA_NOTIFICATION_ID, -1)
		if (notificationId > 0) {
			val kind = intent.getStringExtra(ClaraNotifications.EXTRA_NOTIFICATION_KIND) ?: "chat"
			NotificationManagerCompat
				.from(context)
				.cancel("clara:$kind:$notificationId", stableNotificationId(notificationId))
		}
		ClaraBackgroundSync.enqueueCatchUp(context.applicationContext)
	}

	private fun todoDone(context: Context, intent: Intent) {
		val reminder = reminderFromIntent(intent) ?: return
		MirrorDb(context.applicationContext).use { db ->
			if (!todoCanComplete(db.projectedRows("todos").map(JsonObject::toString), reminder.entityId)) return
			db.enqueueOutbox(
				"todo.update",
				buildJsonObject {
					put("id", reminder.entityId)
					put("done", true)
				},
				"todo-done-${UUID.randomUUID()}",
			)
		}
		cancelReminderNotification(context, reminder)
		ClaraBackgroundSync.enqueueCatchUp(context.applicationContext)
	}

	private fun snooze(context: Context, intent: Intent) {
		val reminder = reminderFromIntent(intent) ?: return
		MirrorDb(context.applicationContext).use { db ->
			ReminderScheduler.snooze(context.applicationContext, db, reminder)
		}
		cancelReminderNotification(context, reminder)
	}

	private fun cancelReminderNotification(context: Context, reminder: ReminderSpec) {
		NotificationManagerCompat
			.from(context)
			.cancel("clara:reminder:${reminder.key}", stableReminderId(reminder.key))
	}

	companion object {
		const val ACTION_TODO_DONE = "clara.app.action.TODO_DONE"
		const val ACTION_SNOOZE = "clara.app.action.SNOOZE_REMINDER"
	}
}
