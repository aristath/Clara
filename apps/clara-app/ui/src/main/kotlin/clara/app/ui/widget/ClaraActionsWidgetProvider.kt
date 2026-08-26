package clara.app.ui.widget

import android.app.PendingIntent
import android.appwidget.AppWidgetManager
import android.appwidget.AppWidgetProvider
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.res.ColorStateList
import android.widget.RemoteViews
import androidx.compose.ui.graphics.toArgb
import clara.app.ui.MainActivity
import clara.app.ui.R
import clara.app.ui.design.ClaraPalettePreference
import clara.app.ui.invocation.ClaraInvocationActions

class ClaraActionsWidgetProvider : AppWidgetProvider() {
	override fun onUpdate(context: Context, manager: AppWidgetManager, appWidgetIds: IntArray) {
		for (id in appWidgetIds) manager.updateAppWidget(id, buildRemoteViews(context))
	}

	companion object {
		internal data class Action(
			val viewId: Int,
			val intentAction: String,
			val requestCode: Int,
		)

		internal val actions =
			listOf(
				Action(R.id.action_new_chat, ClaraInvocationActions.NEW_CHAT, 101),
				Action(R.id.action_quick_prompt, ClaraInvocationActions.QUICK_PROMPT, 102),
				Action(R.id.action_quick_todo, ClaraInvocationActions.QUICK_TODO, 103),
				Action(R.id.action_agenda, ClaraInvocationActions.AGENDA, 104),
				Action(R.id.action_status, ClaraInvocationActions.STATUS, 105),
			)

		internal fun buildRemoteViews(context: Context): RemoteViews =
			RemoteViews(context.packageName, R.layout.clara_actions_widget).apply {
				val colors = ClaraPalettePreference.load(context).colors
				setColorStateList(R.id.actions_widget_root, "setBackgroundTintList", ColorStateList.valueOf(colors.base.toArgb()))
				setTextColor(R.id.actions_widget_name, colors.text.toArgb())
				setTextColor(R.id.actions_widget_section, colors.mauve.toArgb())
				setInt(R.id.actions_widget_rule, "setBackgroundColor", colors.surface1.toArgb())
				for (action in actions) {
					setTextColor(action.viewId, colors.text.toArgb())
					setOnClickPendingIntent(action.viewId, pendingIntent(context, action))
				}
			}

		internal fun activityIntent(context: Context, action: String): Intent =
			Intent(context, MainActivity::class.java)
				.setAction(action)
				.addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP)

		internal fun updateAll(context: Context) {
			val manager = AppWidgetManager.getInstance(context)
			val component = ComponentName(context, ClaraActionsWidgetProvider::class.java)
			for (id in manager.getAppWidgetIds(component)) manager.updateAppWidget(id, buildRemoteViews(context))
		}

		private fun pendingIntent(context: Context, action: Action): PendingIntent =
			PendingIntent.getActivity(
				context,
				action.requestCode,
				activityIntent(context, action.intentAction),
				PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
			)
	}
}
