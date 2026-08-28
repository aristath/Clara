package clara.app.system.automation

import android.app.AlarmManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.util.Log
import clara.app.system.identity.DeviceIdentity
import clara.app.system.sync.AutomationLocalScheduleReconciliation
import clara.app.system.sync.MirrorDb

object AutomationLocalScheduler {
	const val ACTION_WAKE = "clara.app.action.AUTOMATION_LOCAL_SCHEDULE"
	private const val PRIMARY_REQUEST_CODE = 0x434c41
	private const val SAFETY_REQUEST_CODE = 0x434c42

	fun reconcile(
		context: Context,
		db: MirrorDb,
		now: Long = System.currentTimeMillis(),
		force: Boolean = false,
	): AutomationLocalScheduleReconciliation {
		val appContext = context.applicationContext
		val devicePubkey = DeviceIdentity(appContext).publicKeyBase64
		val plan = db.localAutomationSchedulePlan(devicePubkey, now)
		// Pre-arm a distinct safety alarm without replacing the previous primary.
		// A crash before the SQLite commit leaves the old primary plus one harmless
		// safety wake; a crash after it leaves the new schedule covered until the
		// primary alarm is promoted below.
		val candidateAlarmAt = listOfNotNull(plan.future.firstOrNull()?.occurredAt, plan.rescanAt).minOrNull()
		candidateAlarmAt?.let { schedule(appContext, it, safetyPendingIntent(appContext)) }
		val result = db.reconcileAutomationLocalSchedule(plan, devicePubkey, now)
		result.errors.forEach { Log.e("ClaraAutomations", "Local schedule rejected: $it") }
		if (force || result.previousAlarmAt != result.nextAlarmAt) {
			if (result.nextAlarmAt == null) cancelPendingAlarm(appContext, existingPrimaryPendingIntent(appContext))
			else schedule(appContext, result.nextAlarmAt, pendingIntent(appContext))
		}
		cancelPendingAlarm(appContext, existingSafetyPendingIntent(appContext))
		return result
	}

	internal fun pendingIntent(context: Context): PendingIntent =
		PendingIntent.getBroadcast(
			context,
			PRIMARY_REQUEST_CODE,
			Intent(context, AutomationLocalScheduleReceiver::class.java).apply {
				action = ACTION_WAKE
				data = Uri.parse("clara-app://automation/local-schedule/primary")
			},
			PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
		)

	private fun safetyPendingIntent(context: Context): PendingIntent =
		PendingIntent.getBroadcast(
			context,
			SAFETY_REQUEST_CODE,
			Intent(context, AutomationLocalScheduleReceiver::class.java).apply {
				action = ACTION_WAKE
				data = Uri.parse("clara-app://automation/local-schedule/safety")
			},
			PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
		)

	private fun existingPrimaryPendingIntent(context: Context): PendingIntent? =
		PendingIntent.getBroadcast(
			context,
			PRIMARY_REQUEST_CODE,
			Intent(context, AutomationLocalScheduleReceiver::class.java).apply {
				action = ACTION_WAKE
				data = Uri.parse("clara-app://automation/local-schedule/primary")
			},
			PendingIntent.FLAG_NO_CREATE or PendingIntent.FLAG_IMMUTABLE,
		)

	private fun existingSafetyPendingIntent(context: Context): PendingIntent? =
		PendingIntent.getBroadcast(
			context,
			SAFETY_REQUEST_CODE,
			Intent(context, AutomationLocalScheduleReceiver::class.java).apply {
				action = ACTION_WAKE
				data = Uri.parse("clara-app://automation/local-schedule/safety")
			},
			PendingIntent.FLAG_NO_CREATE or PendingIntent.FLAG_IMMUTABLE,
		)

	internal fun hasPendingAlarm(context: Context): Boolean = existingPrimaryPendingIntent(context) != null

	internal fun hasSafetyAlarmForTest(context: Context): Boolean = existingSafetyPendingIntent(context) != null

	fun cancel(context: Context) {
		val appContext = context.applicationContext
		cancelPendingAlarm(appContext, existingPrimaryPendingIntent(appContext))
		cancelPendingAlarm(appContext, existingSafetyPendingIntent(appContext))
	}

	private fun schedule(
		context: Context,
		triggerAt: Long,
		pending: PendingIntent,
	) {
		val manager = context.getSystemService(AlarmManager::class.java)
		if (manager.canScheduleExactAlarms()) {
			manager.setExactAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, triggerAt, pending)
		} else {
			manager.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, triggerAt, pending)
		}
	}

	private fun cancelPendingAlarm(
		context: Context,
		pending: PendingIntent?,
	) {
		pending ?: return
		context.getSystemService(AlarmManager::class.java).cancel(pending)
		pending.cancel()
	}
}
