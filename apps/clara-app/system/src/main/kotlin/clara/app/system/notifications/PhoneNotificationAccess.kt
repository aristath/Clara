package clara.app.system.notifications

import android.app.NotificationManager
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.provider.Settings
import clara.app.system.sync.MirrorDb

class PhoneNotificationAccess(
	context: Context,
) {
	private val appContext = context.applicationContext
	private val component = ComponentName(appContext, ClaraNotificationListenerService::class.java)
	private val settings = PhoneNotificationSettings(appContext)

	fun listenerGranted(): Boolean =
		appContext
			.getSystemService(NotificationManager::class.java)
			?.isNotificationListenerAccessGranted(component) == true

	fun capturePreferences(): NotificationCapturePreferences = settings.preferences()

	fun sources(): List<MirrorDb.PhoneNotificationSource> = MirrorDb(appContext).use(MirrorDb::phoneNotificationSources)

	fun detailSettingsIntent(): Intent =
		Intent(Settings.ACTION_NOTIFICATION_LISTENER_DETAIL_SETTINGS)
			.putExtra(Settings.EXTRA_NOTIFICATION_LISTENER_COMPONENT_NAME, component)
			.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)

	fun setEnabled(value: Boolean) = settings.setEnabled(value)

	fun setIncludeSensitive(value: Boolean) = settings.setIncludeSensitive(value)

	fun setIncludeOngoing(value: Boolean) = settings.setIncludeOngoing(value)

	fun setIncludeSystem(value: Boolean) = settings.setIncludeSystem(value)

	fun appMode(packageName: String): NotificationCaptureMode = settings.appMode(packageName)

	fun channelMode(
		packageName: String,
		channelId: String,
	): NotificationCaptureMode = settings.channelMode(packageName, channelId)

	fun setAppMode(
		packageName: String,
		mode: NotificationCaptureMode,
	) = settings.setAppMode(packageName, mode)

	fun setChannelMode(
		packageName: String,
		channelId: String,
		mode: NotificationCaptureMode,
	) = settings.setChannelMode(packageName, channelId, mode)
}
