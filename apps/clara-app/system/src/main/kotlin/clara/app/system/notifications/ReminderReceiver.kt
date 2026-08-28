package clara.app.system.notifications

import android.app.PendingIntent
import android.annotation.SuppressLint
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import clara.app.system.R
import clara.app.system.sync.MirrorDb
import kotlinx.serialization.json.JsonObject

class ReminderReceiver : BroadcastReceiver() {
	@SuppressLint("MissingPermission") // canPost() verifies POST_NOTIFICATIONS immediately before dispatch.
	override fun onReceive(context: Context, intent: Intent) {
		if (intent.action != ReminderScheduler.ACTION_FIRE) return
		val reminder = reminderFromIntent(intent) ?: return
		val canComplete = MirrorDb(context.applicationContext).use { db ->
			if (reminder.key.startsWith("snooze:")) {
				db.removeSnoozedReminder(reminder.key)
			} else {
				db.removeScheduledReminder(reminder.key)
			}
			ReminderScheduler.reconcile(context.applicationContext, db)
			reminder.type != "todo" || todoCanComplete(db.projectedRows("todos").map(JsonObject::toString), reminder.entityId)
		}
		if (!ClaraNotifications.canPost(context)) return
		ClaraNotifications.createChannels(context)
		val launch = checkNotNull(context.packageManager.getLaunchIntentForPackage(context.packageName)).apply {
			flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP
			putExtra(ClaraNotifications.EXTRA_DESTINATION, reminder.destination)
			putExtra(ClaraNotifications.EXTRA_ENTITY_ID, reminder.entityId.toString())
		}
		val contentIntent =
			PendingIntent.getActivity(
				context,
				stableReminderId(reminder.key),
				launch,
				PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
			)
		val publicVersion =
			NotificationCompat
				.Builder(context, ClaraNotifications.CHANNEL_REMINDERS)
				.withClaraAppearance(context)
				.setSmallIcon(R.drawable.ic_stat_clara)
				.setContentTitle("Clara reminder")
				.build()
		val builder =
			NotificationCompat
				.Builder(context, ClaraNotifications.CHANNEL_REMINDERS)
				.withClaraAppearance(context)
				.setSmallIcon(R.drawable.ic_stat_clara)
				.setContentTitle(reminder.title)
				.setContentText(reminder.body)
				.setContentIntent(contentIntent)
				.setAutoCancel(true)
				.setCategory(NotificationCompat.CATEGORY_REMINDER)
				.setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
				.setPublicVersion(publicVersion)
				.addAction(snoozeAction(context, reminder))
		if (reminder.type == "todo" && canComplete) builder.addAction(todoDoneAction(context, reminder))
		NotificationManagerCompat.from(context).notify("clara:reminder:${reminder.key}", stableReminderId(reminder.key), builder.build())
	}

	private fun snoozeAction(context: Context, reminder: ReminderSpec): NotificationCompat.Action =
		NotificationCompat.Action.Builder(
			R.drawable.ic_stat_clara,
			"Snooze 10 min",
			actionIntent(context, NotificationActionReceiver.ACTION_SNOOZE, reminder),
		).build()

	private fun todoDoneAction(context: Context, reminder: ReminderSpec): NotificationCompat.Action =
		NotificationCompat.Action.Builder(
			R.drawable.ic_stat_clara,
			"Done",
			actionIntent(context, NotificationActionReceiver.ACTION_TODO_DONE, reminder),
		).build()

	private fun actionIntent(
		context: Context,
		action: String,
		reminder: ReminderSpec,
	): PendingIntent =
		PendingIntent.getBroadcast(
			context,
			stableReminderId("$action:${reminder.key}"),
			Intent(context, NotificationActionReceiver::class.java).apply {
				this.action = action
				putReminderExtras(this, reminder)
			},
			PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
		)
}

internal fun reminderFromIntent(intent: Intent): ReminderSpec? {
	val key = intent.getStringExtra(ReminderScheduler.EXTRA_KEY)?.takeIf(String::isNotBlank) ?: return null
	val type = intent.getStringExtra(ReminderScheduler.EXTRA_TYPE)?.takeIf(String::isNotBlank) ?: return null
	val entityId = intent.getLongExtra(ReminderScheduler.EXTRA_ENTITY_ID, 0).takeIf { it != 0L } ?: return null
	val title = intent.getStringExtra(ReminderScheduler.EXTRA_TITLE)?.takeIf(String::isNotBlank) ?: return null
	val body = intent.getStringExtra(ReminderScheduler.EXTRA_BODY)?.takeIf(String::isNotBlank) ?: return null
	val destination = intent.getStringExtra(ReminderScheduler.EXTRA_DESTINATION)?.takeIf(String::isNotBlank) ?: return null
	return ReminderSpec(key, type, entityId, title, body, System.currentTimeMillis(), destination)
}

internal fun putReminderExtras(intent: Intent, reminder: ReminderSpec) {
	intent.putExtra(ReminderScheduler.EXTRA_KEY, reminder.key)
	intent.putExtra(ReminderScheduler.EXTRA_TYPE, reminder.type)
	intent.putExtra(ReminderScheduler.EXTRA_ENTITY_ID, reminder.entityId)
	intent.putExtra(ReminderScheduler.EXTRA_TITLE, reminder.title)
	intent.putExtra(ReminderScheduler.EXTRA_BODY, reminder.body)
	intent.putExtra(ReminderScheduler.EXTRA_DESTINATION, reminder.destination)
}
