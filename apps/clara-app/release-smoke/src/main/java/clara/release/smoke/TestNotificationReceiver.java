package clara.release.smoke;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;

/** Publishes real notifications from a separate UID for Clara's release and listener acceptance tests. */
public final class TestNotificationReceiver extends BroadcastReceiver {
	private static final String CHANNEL = "clara-listener-test";
	private static final String TAG = "clara-listener-lifecycle";
	private static final int NOTIFICATION_ID = 84_026;

	@Override
	public void onReceive(Context context, Intent intent) {
		NotificationManager manager = context.getSystemService(NotificationManager.class);
		manager.createNotificationChannel(
			new NotificationChannel(CHANNEL, "Clara listener test", NotificationManager.IMPORTANCE_LOW)
		);
		String operation = intent.getStringExtra("op");
		if ("post".equals(operation)) {
			Notification notification = new Notification.Builder(context, CHANNEL)
				.setSmallIcon(android.R.drawable.ic_dialog_info)
				.setContentTitle("Lifecycle")
				.setContentText(intent.getStringExtra("text"))
				.setCategory(Notification.CATEGORY_STATUS)
				.build();
			manager.notify(TAG, NOTIFICATION_ID, notification);
		} else if ("cancel".equals(operation)) {
			manager.cancel(TAG, NOTIFICATION_ID);
		}
	}
}
