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
        val (generation, stored) = synchronized(PushNotifications) {
            prefs.getLong("generation", 0) to runCatching { vault.load() }
        }
        if (stored.isFailure) return Result.retry()
        val credentials = stored.getOrNull() ?: return Result.success()
        return try {
            val enabled = prefs.getBoolean("enabled", false) && PushNotifications.allowed(context)
            val messaging = FirebaseMessaging.getInstance()
            if (!enabled) {
                synchronized(PushNotifications) {
                    if (prefs.getLong("generation", 0) != generation) return Result.success()
                    check(prefs.edit().putBoolean("enabled", false).commit())
                    messaging.isAutoInitEnabled = false
                }
                Authentication(vault).updatePush(credentials, PushNotifications.id(context), null)
                val unregister = synchronized(PushNotifications) {
                    if (prefs.getLong("generation", 0) != generation) return Result.success()
                    messaging.unregister()
                }
                Tasks.await(unregister, 30, TimeUnit.SECONDS)
                synchronized(PushNotifications) {
                    if (prefs.getLong("generation", 0) == generation)
                        check(prefs.edit().remove("binding").remove("fid").commit())
                }
            } else {
                var fid = prefs.getString("fid", null)
                if (fid == null) {
                    Tasks.await(messaging.register(), 30, TimeUnit.SECONDS)
                    fid = prefs.getString("fid", null) ?: return Result.retry()
                }
                val binding = Authentication(vault).updatePush(credentials, PushNotifications.id(context), fid)
                synchronized(PushNotifications) {
                    if (prefs.getLong("generation", 0) == generation && prefs.getBoolean("enabled", false))
                        check(prefs.edit().putString("binding", binding).commit())
                }
            }
            Result.success()
        } catch (_: DeviceRevoked) {
            synchronized(PushNotifications) {
                if (prefs.getLong("generation", 0) != generation) return Result.success()
                FirebaseMessaging.getInstance().isAutoInitEnabled = false
                androidx.core.app.NotificationManagerCompat.from(context).cancelAll()
                check(prefs.edit().putBoolean("enabled", false).remove("binding").remove("fid").commit())
            }
            Result.success()
        } catch (_: Exception) { Result.retry() }
    }
}
