package clara.app.system.notifications

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.util.Log
import clara.app.system.automation.AutomationLocalScheduler
import clara.app.system.sync.MirrorDb
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch

class ReminderRestoreReceiver : BroadcastReceiver() {
	override fun onReceive(context: Context, intent: Intent) {
		if (!shouldRestoreReminders(intent.action)) return
		val appContext = context.applicationContext
		val pending = goAsync()
		if (pending == null) {
			restoreReminderAlarms(appContext)
			return
		}
		CoroutineScope(Dispatchers.IO).launch {
			try {
				restoreReminderAlarms(appContext)
			} catch (error: Exception) {
				Log.e("ClaraReminders", "Unable to restore reminder alarms", error)
			} finally {
				pending.finish()
			}
		}
	}
}

internal fun restoreReminderAlarms(context: Context) {
	MirrorDb(context.applicationContext).use { db ->
		ReminderScheduler.reconcile(context.applicationContext, db, force = true)
		AutomationLocalScheduler.reconcile(context.applicationContext, db, force = true)
	}
}

internal fun shouldRestoreReminders(action: String?): Boolean =
	action in
		setOf(
			Intent.ACTION_BOOT_COMPLETED,
			Intent.ACTION_MY_PACKAGE_REPLACED,
			Intent.ACTION_TIME_CHANGED,
			Intent.ACTION_TIMEZONE_CHANGED,
			Intent.ACTION_DATE_CHANGED,
		)
