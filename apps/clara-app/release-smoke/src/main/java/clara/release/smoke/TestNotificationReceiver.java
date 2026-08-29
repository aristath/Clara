package clara.release.smoke;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.RemoteInput;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.os.Bundle;

/** Publishes real notifications from a separate UID for Clara's release and listener acceptance tests. */
public final class TestNotificationReceiver extends BroadcastReceiver {
	private static final String CHANNEL = "clara-listener-test";
	private static final String TAG = "clara-listener-lifecycle";
	private static final int NOTIFICATION_ID = 84_026;
	private static final String RESULT_TAG = "clara-listener-result";
	private static final int RESULT_ID = 84_027;
	private static final String REMOTE_REPLY = "reply";
	private static final String RESULT_PREFS = "notification-fixture";

	@Override
	public void onReceive(Context context, Intent intent) {
		NotificationManager manager = context.getSystemService(NotificationManager.class);
		manager.createNotificationChannel(
			new NotificationChannel(CHANNEL, "Clara listener test", NotificationManager.IMPORTANCE_LOW)
		);
		String operation = intent.getStringExtra("op");
		if ("post".equals(operation)) {
			String slot = intent.getStringExtra("slot");
			String notificationTag = slot == null ? TAG : TAG + ":" + slot;
			int notificationId = slot == null ? NOTIFICATION_ID : NOTIFICATION_ID + 1 + Math.floorMod(slot.hashCode(), 1000);
			PendingIntent open = PendingIntent.getBroadcast(
				context,
				notificationId * 2,
				new Intent(context, TestNotificationReceiver.class).putExtra("op", "opened"),
				PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE
			);
			PendingIntent invoke = PendingIntent.getBroadcast(
				context,
				notificationId * 2 + 1,
				new Intent(context, TestNotificationReceiver.class).putExtra("op", "invoked"),
				PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_MUTABLE
			);
			RemoteInput reply = new RemoteInput.Builder(REMOTE_REPLY).setLabel("Reply").build();
			Notification.Action replyAction = new Notification.Action.Builder(
				android.R.drawable.ic_menu_send,
				"Reply",
				invoke
			).addRemoteInput(reply).build();
			String category = intent.getStringExtra("category");
			Notification notification = new Notification.Builder(context, CHANNEL)
				.setSmallIcon(android.R.drawable.ic_dialog_info)
				.setContentTitle("Lifecycle")
				.setContentText(intent.getStringExtra("text"))
				.setCategory(category == null ? Notification.CATEGORY_STATUS : category)
				.setContentIntent(open)
				.addAction(replyAction)
				.build();
			manager.notify(notificationTag, notificationId, notification);
		} else if ("cancel".equals(operation)) {
			manager.cancelAll();
		} else if ("opened".equals(operation) || "invoked".equals(operation)) {
			Bundle results = RemoteInput.getResultsFromIntent(intent);
			CharSequence reply = results == null ? null : results.getCharSequence(REMOTE_REPLY);
			String text = operation + (reply == null ? "" : ":" + reply);
			context.getSharedPreferences(RESULT_PREFS, Context.MODE_PRIVATE).edit().putString("last_result", text).commit();
			Notification result = new Notification.Builder(context, CHANNEL)
				.setSmallIcon(android.R.drawable.ic_dialog_info)
				.setContentTitle("Action result")
				.setContentText(text)
				.build();
			manager.notify(RESULT_TAG, RESULT_ID, result);
		} else if ("notification_status".equals(operation)) {
			String result = context.getSharedPreferences(RESULT_PREFS, Context.MODE_PRIVATE).getString("last_result", "none");
			setResultData("result=" + result);
		} else if ("notification_reset".equals(operation)) {
			manager.cancelAll();
			context.getSharedPreferences(RESULT_PREFS, Context.MODE_PRIVATE).edit().clear().commit();
			setResultData("reset=true");
		} else if ("accessibility_status".equals(operation)) {
			boolean clicked = context.getSharedPreferences("accessibility-fixture", Context.MODE_PRIVATE)
				.getBoolean("clicked", false);
			setResultData("clicked=" + clicked);
		} else if ("accessibility_reset".equals(operation)) {
			context.getSharedPreferences("accessibility-fixture", Context.MODE_PRIVATE).edit().clear().commit();
			setResultData("reset=true");
		}
	}
}
