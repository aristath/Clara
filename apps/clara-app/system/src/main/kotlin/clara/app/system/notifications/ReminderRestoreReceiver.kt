package clara.app.system.notifications

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import clara.app.system.sync.MirrorDb

class ReminderRestoreReceiver : BroadcastReceiver() {
	override fun onReceive(context: Context, intent: Intent) {
		if (intent.action !in setOf(Intent.ACTION_BOOT_COMPLETED, Intent.ACTION_MY_PACKAGE_REPLACED)) return
		MirrorDb(context.applicationContext).use { db ->
			ReminderScheduler.reconcile(context.applicationContext, db, force = true)
		}
	}
}
