package clara.app

import android.Manifest
import android.app.NotificationChannel
import android.app.NotificationManager
import android.content.Context
import android.content.pm.PackageManager
import android.os.Build
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import androidx.work.BackoffPolicy
import androidx.work.Constraints
import androidx.work.ExistingWorkPolicy
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.WorkManager
import com.google.firebase.messaging.FirebaseMessaging
import java.util.UUID
import java.util.concurrent.TimeUnit

object PushNotifications {
    const val CHANNEL = "clara_notifications"
    fun preferences(context: Context) = context.getSharedPreferences("push", Context.MODE_PRIVATE)
    fun allowed(context: Context): Boolean =
        (Build.VERSION.SDK_INT < 33 || ContextCompat.checkSelfPermission(context, Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED) &&
        NotificationManagerCompat.from(context).areNotificationsEnabled()
    fun status(context: Context): String {
        val prefs = preferences(context)
        if (!prefs.getBoolean("enabled", false) || !allowed(context)) return "disabled"
        return if (prefs.contains("binding")) "enabled" else "pending"
    }
    fun channel(context: Context) {
        context.getSystemService(NotificationManager::class.java).createNotificationChannel(
            NotificationChannel(CHANNEL, "Clara notifications", NotificationManager.IMPORTANCE_DEFAULT))
    }
    @Synchronized fun id(context: Context): String {
        val prefs = preferences(context)
        prefs.getString("id", null)?.let { return it }
        val id = UUID.randomUUID().toString()
        check(prefs.edit().putString("id", id).commit())
        return id
    }
    @Synchronized fun resetBinding(context: Context) {
        val prefs = preferences(context)
        check(prefs.edit().remove("binding").putLong("generation", prefs.getLong("generation", 0) + 1).commit())
    }
    @Synchronized fun enable(context: Context) {
        resetBinding(context)
        channel(context)
        check(preferences(context).edit().putBoolean("enabled", true).commit())
        FirebaseMessaging.getInstance().isAutoInitEnabled = true
        enqueue(context)
    }
    @Synchronized fun disable(context: Context) {
        resetBinding(context)
        check(preferences(context).edit().putBoolean("enabled", false).commit())
        FirebaseMessaging.getInstance().isAutoInitEnabled = false
        NotificationManagerCompat.from(context).cancelAll()
        enqueue(context)
    }
    fun enqueue(context: Context) {
        val work = OneTimeWorkRequestBuilder<PushRegistrationWorker>()
            .setConstraints(Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build())
            .setBackoffCriteria(BackoffPolicy.EXPONENTIAL, 30, TimeUnit.SECONDS).build()
        WorkManager.getInstance(context).enqueueUniqueWork("clara-push-registration", ExistingWorkPolicy.APPEND_OR_REPLACE, work)
    }
}
