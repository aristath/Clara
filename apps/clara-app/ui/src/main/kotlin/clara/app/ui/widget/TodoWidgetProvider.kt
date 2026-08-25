package clara.app.ui.widget

import android.app.PendingIntent
import android.appwidget.AppWidgetManager
import android.appwidget.AppWidgetProvider
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.view.View
import android.widget.RemoteViews
import clara.app.system.service.ClaraBackgroundSync
import clara.app.system.service.ClaraDataNotifications
import clara.app.system.sync.MirrorDb
import clara.app.ui.MainActivity
import clara.app.ui.R
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import java.time.LocalDateTime
import java.util.UUID

class TodoWidgetProvider : AppWidgetProvider() {
	override fun onUpdate(context: Context, manager: AppWidgetManager, appWidgetIds: IntArray) {
		for (id in appWidgetIds) manager.updateAppWidget(id, buildRemoteViews(context))
	}

	override fun onReceive(context: Context, intent: Intent) {
		super.onReceive(context, intent)
		when (intent.action) {
			ACTION_COMPLETE -> completeTodo(context, intent.getIntExtra(EXTRA_TODO_ID, -1))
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
		if (todoId <= 0) return
		val db = MirrorDb(context.applicationContext)
		val queued =
			try {
				db.enqueueOutbox(
					"todo.update",
					buildJsonObject { put("id", todoId); put("done", true) },
					UUID.randomUUID().toString(),
				)
			} finally {
				db.close()
			}
		if (queued) {
			pendingPreferences(context).edit().putLong(todoId.toString(), System.currentTimeMillis()).apply()
			ClaraBackgroundSync.enqueueCatchUp(context)
			updateAll(context)
		}
	}

	companion object {
		internal const val ACTION_COMPLETE = "clara.app.action.WIDGET_COMPLETE_TODO"
		internal const val ACTION_REFRESH = "clara.app.action.WIDGET_REFRESH_TODOS"
		internal const val EXTRA_TODO_ID = "todoId"
		private const val PENDING_PREFS = "todo_widget_pending"
		private const val PENDING_EXPIRY_MS = 15 * 60_000L
		private const val MAX_ROWS = 4

		private val rowIds =
			listOf(
				Triple(R.id.todo_row_1, R.id.todo_title_1, R.id.todo_due_1),
				Triple(R.id.todo_row_2, R.id.todo_title_2, R.id.todo_due_2),
				Triple(R.id.todo_row_3, R.id.todo_title_3, R.id.todo_due_3),
				Triple(R.id.todo_row_4, R.id.todo_title_4, R.id.todo_due_4),
			)
		private val checkIds = listOf(R.id.todo_check_1, R.id.todo_check_2, R.id.todo_check_3, R.id.todo_check_4)

		internal fun buildRemoteViews(context: Context, now: LocalDateTime = LocalDateTime.now()): RemoteViews {
			val views = RemoteViews(context.packageName, R.layout.todo_widget)
			val allItems = loadItems(context, now)
			val items = allItems.take(MAX_ROWS)
			views.setTextViewText(R.id.widget_count, "${allItems.size} OPEN")
			views.setOnClickPendingIntent(R.id.widget_header, openTodosIntent(context))
			views.setOnClickPendingIntent(R.id.widget_empty, openTodosIntent(context))
			views.setOnClickPendingIntent(R.id.widget_refresh, refreshIntent(context))
			views.setViewVisibility(R.id.widget_empty, if (items.isEmpty()) View.VISIBLE else View.GONE)
			for (index in rowIds.indices) {
				val (rowId, titleId, dueId) = rowIds[index]
				val item = items.getOrNull(index)
				views.setViewVisibility(rowId, if (item == null) View.GONE else View.VISIBLE)
				if (item == null) continue
				views.setTextViewText(titleId, item.title)
				views.setTextViewText(dueId, widgetDueLabel(item, now))
				views.setTextColor(dueId, context.getColor(if (item.due?.toLocalDate()?.isBefore(now.toLocalDate()) == true) R.color.widget_overdue else R.color.widget_accent))
				views.setOnClickPendingIntent(rowId, openTodosIntent(context))
				views.setOnClickPendingIntent(checkIds[index], completeIntent(context, item.id))
			}
			return views
		}

		internal fun loadItems(context: Context, now: LocalDateTime = LocalDateTime.now()): List<TodoWidgetItem> {
			val db = MirrorDb(context.applicationContext)
			val rows =
				try {
					db.rows("todos").values.mapNotNull { runCatching { Json.parseToJsonElement(it) as? JsonObject }.getOrNull() }
				} finally {
					db.close()
				}
			val pending = activePendingIds(context)
			return todoWidgetItems(rows, now).filterNot { it.id in pending }
		}

		internal fun updateAll(context: Context) {
			val manager = AppWidgetManager.getInstance(context)
			val component = ComponentName(context, TodoWidgetProvider::class.java)
			for (id in manager.getAppWidgetIds(component)) manager.updateAppWidget(id, buildRemoteViews(context))
		}

		private fun openTodosIntent(context: Context): PendingIntent =
			PendingIntent.getActivity(
				context,
				0,
				Intent(context, MainActivity::class.java)
					.putExtra(MainActivity.EXTRA_DESTINATION, "TODOS")
					.addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP),
				PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
			)

		private fun completeIntent(context: Context, todoId: Int): PendingIntent =
			PendingIntent.getBroadcast(
				context,
				todoId,
				Intent(context, TodoWidgetProvider::class.java).setAction(ACTION_COMPLETE).putExtra(EXTRA_TODO_ID, todoId),
				PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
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
