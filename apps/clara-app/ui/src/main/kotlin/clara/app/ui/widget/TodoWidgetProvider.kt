package clara.app.ui.widget

import android.app.PendingIntent
import android.appwidget.AppWidgetManager
import android.appwidget.AppWidgetProvider
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.res.ColorStateList
import android.view.View
import android.widget.RemoteViews
import androidx.compose.ui.graphics.toArgb
import clara.app.system.service.ClaraBackgroundSync
import clara.app.system.service.ClaraDataNotifications
import clara.app.system.sync.MirrorDb
import clara.app.ui.MainActivity
import clara.app.ui.R
import clara.app.ui.design.ClaraPalettePreference
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import java.time.LocalDateTime
import java.util.UUID

class TodoWidgetProvider : AppWidgetProvider() {
	override fun onUpdate(context: Context, manager: AppWidgetManager, appWidgetIds: IntArray) {
		for (id in appWidgetIds) update(context, manager, id)
	}

	override fun onReceive(context: Context, intent: Intent) {
		super.onReceive(context, intent)
		when (intent.action) {
			ACTION_COMPLETE -> completeTodo(context, intent.getIntExtra(EXTRA_TODO_ID, -1))
			ACTION_OPEN -> context.startActivity(openTodosActivityIntent(context).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
			ACTION_REFRESH -> {
				ClaraBackgroundSync.enqueueCatchUp(context)
				updateAll(context)
			}
			ClaraDataNotifications.ACTION_DATA_CHANGED -> {
				pendingPreferences(context).edit().clear().apply()
				updateAll(context)
			}
		}
	}

	private fun completeTodo(context: Context, todoId: Int) {
		if (enqueueCompletion(context, todoId)) {
			pendingPreferences(context).edit().putLong(todoId.toString(), System.currentTimeMillis()).apply()
			ClaraBackgroundSync.enqueueCatchUp(context)
			updateAll(context)
		}
	}

	companion object {
		internal const val ACTION_COMPLETE = "clara.app.action.WIDGET_COMPLETE_TODO"
		internal const val ACTION_OPEN = "clara.app.action.WIDGET_OPEN_TODOS"
		internal const val ACTION_REFRESH = "clara.app.action.WIDGET_REFRESH_TODOS"
		internal const val EXTRA_TODO_ID = "todoId"
		private const val PENDING_PREFS = "todo_widget_pending"
		private const val PENDING_EXPIRY_MS = 15 * 60_000L

		internal fun buildRemoteViews(
			context: Context,
			now: LocalDateTime = LocalDateTime.now(),
		): RemoteViews {
			val views = RemoteViews(context.packageName, R.layout.todo_widget)
			val colors = ClaraPalettePreference.load(context).colors
			views.setColorStateList(R.id.widget_root, "setBackgroundTintList", ColorStateList.valueOf(colors.base.toArgb()))
			views.setTextColor(R.id.widget_name, colors.text.toArgb())
			views.setTextColor(R.id.widget_section, colors.mauve.toArgb())
			views.setTextColor(R.id.widget_count, colors.subtext0.toArgb())
			views.setTextColor(R.id.widget_empty, colors.subtext0.toArgb())
			views.setInt(R.id.widget_rule, "setBackgroundColor", colors.surface1.toArgb())
			views.setColorStateList(R.id.widget_refresh, "setImageTintList", ColorStateList.valueOf(colors.subtext0.toArgb()))
			val allItems = loadItems(context)
			views.setTextViewText(R.id.widget_count, "${allItems.size} OPEN")
			views.setOnClickPendingIntent(R.id.widget_header, openTodosIntent(context))
			views.setOnClickPendingIntent(R.id.widget_refresh, refreshIntent(context))
			val collection = buildCollection(context, allItems, now)
			views.setRemoteAdapter(R.id.todo_list, collection)
			views.setEmptyView(R.id.todo_list, R.id.widget_empty)
			views.setViewVisibility(R.id.todo_list, if (allItems.isEmpty()) View.GONE else View.VISIBLE)
			views.setViewVisibility(R.id.widget_empty, if (allItems.isEmpty()) View.VISIBLE else View.GONE)
			views.setOnClickPendingIntent(R.id.widget_empty, openTodosIntent(context))
			views.setPendingIntentTemplate(R.id.todo_list, itemIntentTemplate(context))
			return views
		}

		internal fun loadItems(context: Context): List<TodoWidgetItem> {
			val db = MirrorDb(context.applicationContext)
			val rows =
				try {
					db.rows("todos").values.mapNotNull { runCatching { Json.parseToJsonElement(it) as? JsonObject }.getOrNull() }
				} finally {
					db.close()
				}
			val pending = activePendingIds(context)
			return todoWidgetItems(rows).filterNot { it.id in pending }
		}

		internal fun enqueueCompletion(context: Context, todoId: Int): Boolean {
			if (todoId <= 0) return false
			val db = MirrorDb(context.applicationContext)
			return try {
				val rows =
					db.rows("todos").values.mapNotNull {
						runCatching { Json.parseToJsonElement(it) as? JsonObject }.getOrNull()
					}
				if (todoWidgetItems(rows).none { it.id == todoId && !it.blocked }) return false
				db.enqueueOutbox(
					"todo.update",
					buildJsonObject { put("id", todoId); put("done", true) },
					UUID.randomUUID().toString(),
				)
			} finally {
				db.close()
			}
		}

		internal fun updateAll(context: Context) {
			val manager = AppWidgetManager.getInstance(context)
			val component = ComponentName(context, TodoWidgetProvider::class.java)
			for (id in manager.getAppWidgetIds(component)) update(context, manager, id)
		}

		private fun update(context: Context, manager: AppWidgetManager, appWidgetId: Int) {
			manager.updateAppWidget(appWidgetId, buildRemoteViews(context))
		}

		internal fun buildCollection(
			context: Context,
			items: List<TodoWidgetItem>,
			now: LocalDateTime,
		): RemoteViews.RemoteCollectionItems =
			RemoteViews.RemoteCollectionItems.Builder()
				.setHasStableIds(true)
				.setViewTypeCount(1)
				.apply { items.forEach { addItem(it.id.toLong(), buildItemRemoteViews(context, it, now)) } }
				.build()

		internal fun buildItemRemoteViews(
			context: Context,
			item: TodoWidgetItem,
			now: LocalDateTime,
		): RemoteViews =
			RemoteViews(context.packageName, R.layout.todo_widget_item).apply {
				val colors = ClaraPalettePreference.load(context).colors
				setTextViewText(R.id.todo_title, item.title)
				setTextColor(R.id.todo_title, colors.text.toArgb())
				setTextViewText(R.id.todo_due, widgetDueLabel(item, now))
				setTextColor(
					R.id.todo_due,
					if (item.due?.toLocalDate()?.isBefore(now.toLocalDate()) == true) colors.red.toArgb() else colors.mauve.toArgb(),
				)
				setColorStateList(R.id.todo_check, "setImageTintList", ColorStateList.valueOf(colors.mauve.toArgb()))
				setOnClickFillInIntent(R.id.todo_row, Intent().setAction(ACTION_OPEN))
				setBoolean(R.id.todo_check, "setEnabled", !item.blocked)
				setInt(R.id.todo_check, "setImageAlpha", if (item.blocked) 96 else 255)
				setContentDescription(R.id.todo_check, if (item.blocked) "Blocked ${item.title}" else "Complete ${item.title}")
				if (!item.blocked) {
					setOnClickFillInIntent(
						R.id.todo_check,
						Intent()
							.setAction(ACTION_COMPLETE)
							.putExtra(EXTRA_TODO_ID, item.id),
					)
				}
			}

		private fun openTodosIntent(context: Context): PendingIntent =
			PendingIntent.getActivity(
				context,
				0,
				openTodosActivityIntent(context),
				PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
			)

		private fun openTodosActivityIntent(context: Context): Intent =
			Intent(context, MainActivity::class.java)
				.putExtra(MainActivity.EXTRA_DESTINATION, "TODOS")
				.addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP)

		private fun itemIntentTemplate(context: Context): PendingIntent =
			PendingIntent.getBroadcast(
				context,
				0,
				Intent(context, TodoWidgetProvider::class.java),
				PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_MUTABLE,
			)

		private fun refreshIntent(context: Context): PendingIntent =
			PendingIntent.getBroadcast(
				context,
				0,
				Intent(context, TodoWidgetProvider::class.java).setAction(ACTION_REFRESH),
				PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
			)

		private fun pendingPreferences(context: Context) =
			context.applicationContext.getSharedPreferences(PENDING_PREFS, Context.MODE_PRIVATE)

		private fun activePendingIds(context: Context): Set<Int> {
			val now = System.currentTimeMillis()
			val prefs = pendingPreferences(context)
			val active = mutableSetOf<Int>()
			val expired = mutableListOf<String>()
			for ((key, value) in prefs.all) {
				val id = key.toIntOrNull() ?: continue
				val at = value as? Long ?: continue
				if (now - at < PENDING_EXPIRY_MS) active += id else expired += key
			}
			if (expired.isNotEmpty()) prefs.edit().also { editor -> expired.forEach(editor::remove) }.apply()
			return active
		}
	}
}
