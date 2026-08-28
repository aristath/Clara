package clara.app.system.automation

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.util.Log
import clara.app.system.sync.MirrorDb
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch

class AutomationLocalScheduleReceiver : BroadcastReceiver() {
	override fun onReceive(context: Context, intent: Intent) {
		if (intent.action != AutomationLocalScheduler.ACTION_WAKE) return
		val appContext = context.applicationContext
		val pending = goAsync()
		if (pending == null) {
			reconcile(appContext)
			return
		}
		CoroutineScope(Dispatchers.IO).launch {
			try {
				reconcile(appContext)
			} catch (error: Exception) {
				Log.e("ClaraAutomations", "Unable to process the local automation schedule", error)
			} finally {
				pending.finish()
			}
		}
	}

	private fun reconcile(context: Context) {
		MirrorDb(context).use { db -> AutomationLocalScheduler.reconcile(context, db, force = true) }
	}
}
