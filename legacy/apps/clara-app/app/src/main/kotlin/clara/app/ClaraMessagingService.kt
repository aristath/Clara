package clara.app

import android.app.PendingIntent
import android.content.Intent
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import com.google.firebase.messaging.FirebaseMessagingService
import com.google.firebase.messaging.RemoteMessage

class ClaraMessagingService : FirebaseMessagingService() {
    override fun onRegistered(installationId: String) {
        check(PushNotifications.preferences(this).edit().putString("fid", installationId).commit())
        PushNotifications.enqueue(this)
    }
    override fun onUnregistered(installationId: String) {
        val prefs = PushNotifications.preferences(this)
        if (prefs.getString("fid", null) == installationId) {
            check(prefs.edit().remove("fid").remove("binding").commit())
            if (prefs.getBoolean("enabled", false)) PushNotifications.enqueue(this)
        }
    }
    @android.annotation.SuppressLint("MissingPermission")
    override fun onMessageReceived(message: RemoteMessage) {
        val prefs = PushNotifications.preferences(this)
        if (!prefs.getBoolean("enabled", false) || !PushNotifications.allowed(this)) return
        if (runCatching { DeviceVault(this).load() }.getOrNull() == null) return
        val binding = prefs.getString("binding", null) ?: return
        if (message.data["binding"] != binding) return
        val messageId = message.data["messageId"]?.toLongOrNull() ?: return
        PushNotifications.channel(this)
        val intent = Intent(this, MainActivity::class.java).putExtra("clara.notification", true)
            .addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP)
        val action = PendingIntent.getActivity(this, 0, intent, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
        val notification = NotificationCompat.Builder(this, PushNotifications.CHANNEL)
            .setSmallIcon(R.drawable.ic_notification).setContentTitle("Clara")
            .setContentText("You have a new notification in Clara.")
            .setContentIntent(action).setAutoCancel(true).setOnlyAlertOnce(true)
            .setVisibility(NotificationCompat.VISIBILITY_PRIVATE).build()
        NotificationManagerCompat.from(this).notify("clara-$messageId", 0, notification)
    }
}
