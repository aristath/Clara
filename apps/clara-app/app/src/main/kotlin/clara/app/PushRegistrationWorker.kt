package clara.app

import android.content.Context
import androidx.work.Worker
import androidx.work.WorkerParameters
import com.google.android.gms.tasks.Tasks
import com.google.firebase.messaging.FirebaseMessaging
import java.util.concurrent.TimeUnit

/** Persisted WorkManager retries survive loss of connectivity and process restarts. */
class PushRegistrationWorker(context: Context, parameters: WorkerParameters) : Worker(context, parameters) {
    override fun doWork(): Result {
        val context = applicationContext
        val prefs = PushNotifications.preferences(context)
        val vault = DeviceVault(context)
        val credentials = runCatching { vault.load() }.getOrNull() ?: return Result.success()
        return try {
            val enabled = prefs.getBoolean("enabled", false) && PushNotifications.allowed(context)
            val messaging = FirebaseMessaging.getInstance()
            if (!enabled) {
                check(prefs.edit().putBoolean("enabled", false).commit())
                messaging.isAutoInitEnabled = false
                Authentication(vault).updatePush(credentials, PushNotifications.id(context), null)
                Tasks.await(messaging.unregister(), 30, TimeUnit.SECONDS)
                check(prefs.edit().remove("binding").remove("fid").commit())
            } else {
                var fid = prefs.getString("fid", null)
                if (fid == null) {
                    Tasks.await(messaging.register(), 30, TimeUnit.SECONDS)
                    fid = prefs.getString("fid", null) ?: return Result.retry()
                }
                val binding = Authentication(vault).updatePush(credentials, PushNotifications.id(context), fid)
                if (prefs.getBoolean("enabled", false)) check(prefs.edit().putString("binding", binding).commit())
            }
            Result.success()
        } catch (_: DeviceRevoked) {
            FirebaseMessaging.getInstance().isAutoInitEnabled = false
            androidx.core.app.NotificationManagerCompat.from(context).cancelAll()
            check(prefs.edit().putBoolean("enabled", false).remove("binding").remove("fid").commit())
            Result.success()
        } catch (_: Exception) { Result.retry() }
    }
}
