package clara.app.system.service

import android.content.Context
import android.content.Intent

/** Process-agnostic signal for surfaces backed by the offline mirror, such as widgets. */
object ClaraDataNotifications {
	const val ACTION_DATA_CHANGED = "clara.app.action.DATA_CHANGED"

	fun notifyChanged(context: Context) {
		context.sendBroadcast(Intent(ACTION_DATA_CHANGED).setPackage(context.packageName))
	}
}
