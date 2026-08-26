package clara.app.system.notifications

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import androidx.core.app.NotificationManagerCompat
import androidx.core.app.RemoteInput
import clara.app.system.service.ClaraBackgroundSync
import clara.app.system.sync.MirrorDb
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import java.util.UUID

class NotificationActionReceiver : BroadcastReceiver() {
	override fun onReceive(context: Context, intent: Intent) {
		if (intent.action != ClaraNotifications.ACTION_INLINE_REPLY) return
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
}
