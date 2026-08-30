package clara.app.ui.widget

import android.content.Context
import android.content.ContextWrapper
import android.content.SharedPreferences
import android.database.DatabaseErrorHandler
import android.database.sqlite.SQLiteDatabase
import android.database.sqlite.SQLiteDatabase.CursorFactory
import android.graphics.drawable.ColorDrawable
import android.view.View
import android.widget.FrameLayout
import android.widget.ImageView
import android.widget.TextView
import androidx.compose.ui.graphics.toArgb
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import clara.app.system.sync.MirrorDb
import clara.app.ui.R
import clara.app.ui.design.ClaraPalette
import clara.app.ui.design.ClaraPalettePreference
import clara.app.ui.design.todoTagColors
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.add
import kotlinx.serialization.json.put
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import java.io.File
import java.time.LocalDateTime

@RunWith(AndroidJUnit4::class)
class TodoWidgetProviderInstrumentedTest {
	private val appContext = ApplicationProvider.getApplicationContext<Context>()
	private val context = IsolatedWidgetContext(appContext)

	@Before
	fun resetMirror() {
		SQLiteDatabase.deleteDatabase(context.getDatabasePath(MirrorDb.NAME))
		context.getSharedPreferences("todo_widget_pending", Context.MODE_PRIVATE).edit().clear().commit()
		context.getSharedPreferences("appearance_preferences", Context.MODE_PRIVATE).edit().clear().commit()
	}

	@After
	fun cleanMirror() {
		SQLiteDatabase.deleteDatabase(context.getDatabasePath(MirrorDb.NAME))
		context.getSharedPreferences("todo_widget_pending", Context.MODE_PRIVATE).edit().clear().commit()
		context.getSharedPreferences("appearance_preferences", Context.MODE_PRIVATE).edit().clear().commit()
	}

	@Test
	fun widgetRendersMirrorRowsAndQueuesCompletion() {
		ClaraPalettePreference.save(context, ClaraPalette.LATTE)
		MirrorDb(context).use { db ->
			db.replaceRows(
				"todos",
				(12..19).associate { id ->
					id.toString() to
						buildJsonObject {
							put("id", id)
							put("title", if (id == 12) "Renew passport" else "Todo $id")
							put("done", false)
							put("priority", "high")
							put("sort_order", id.toString())
							if (id == 12) put("tags", buildJsonArray { add("admin"); add("renewal") })
							if (id % 2 == 0) put("due_at", """{"year":2099,"month":8,"day":26}""")
						}.toString()
				},
			)
		}

		val now = LocalDateTime.of(2099, 8, 25, 9, 0)
		val root = TodoWidgetProvider.buildRemoteViews(context, now).apply(context, FrameLayout(context))
		assertEquals(View.VISIBLE, root.findViewById<View>(R.id.todo_list).visibility)
		assertEquals(ClaraPalette.LATTE.colors.text.toArgb(), root.findViewById<TextView>(R.id.widget_name).currentTextColor)
		assertEquals(ClaraPalette.LATTE.colors.mauve.toArgb(), root.findViewById<TextView>(R.id.widget_section).currentTextColor)

		val items = TodoWidgetProvider.loadItems(context)
		val collection = TodoWidgetProvider.buildCollection(context, items, now)
		assertEquals(8, collection.itemCount)
		assertEquals(12L, collection.getItemId(0))
		assertEquals(19L, collection.getItemId(7))
		val firstRow = collection.getItemView(0).apply(context, FrameLayout(context))
		val tagColors = requireNotNull(todoTagColors("admin", ClaraPalette.LATTE.colors))
		assertEquals("Renew passport", firstRow.findViewById<TextView>(R.id.todo_title).text.toString())
		assertEquals(tagColors.container.toArgb(), (firstRow.background as ColorDrawable).color)
		assertEquals(tagColors.content.toArgb(), firstRow.findViewById<TextView>(R.id.todo_title).currentTextColor)
		assertEquals("TOMORROW", firstRow.findViewById<TextView>(R.id.todo_due).text.toString())
		assertEquals(tagColors.content.toArgb(), firstRow.findViewById<TextView>(R.id.todo_due).currentTextColor)
		assertTrue(firstRow.findViewById<ImageView>(R.id.todo_check).drawable != null)
		val lastRow = collection.getItemView(7).apply(context, FrameLayout(context))
		assertEquals("Todo 19", lastRow.findViewById<TextView>(R.id.todo_title).text.toString())
		assertEquals("NO DATE", lastRow.findViewById<TextView>(R.id.todo_due).text.toString())

		assertTrue(TodoWidgetProvider.enqueueCompletion(context, 12))
		assertTrue(TodoWidgetProvider.loadItems(context).none { it.id == 12 })

		MirrorDb(context).use { db ->
			val write = db.pendingOutbox().single()
			assertEquals("todo.update", write.op)
			assertTrue(write.payload.contains("\"id\":12"))
			assertTrue(write.payload.contains("\"done\":true"))
		}
	}

	@Test
	fun widgetRefusesCompletionForBlockedTodo() {
		MirrorDb(context).use { db ->
			db.replaceRows(
				"todos",
				mapOf(
					"1" to buildJsonObject { put("id", 1); put("title", "Prerequisite"); put("done", false) }.toString(),
					"2" to
						buildJsonObject {
							put("id", 2)
							put("title", "Blocked")
							put("done", false)
							put("dependencyIds", buildJsonArray { add(1) })
						}.toString(),
				),
			)
		}

		assertEquals(false, TodoWidgetProvider.enqueueCompletion(context, 2))
		MirrorDb(context).use { db -> assertTrue(db.pendingOutbox().isEmpty()) }
	}
}

private class IsolatedWidgetContext(
	base: Context,
) : ContextWrapper(base) {
	override fun getApplicationContext(): Context = this

	override fun getDatabasePath(name: String): File = super.getDatabasePath("widget-test-$name")

	override fun openOrCreateDatabase(name: String, mode: Int, factory: CursorFactory?): SQLiteDatabase =
		super.openOrCreateDatabase("widget-test-$name", mode, factory)

	override fun openOrCreateDatabase(
		name: String,
		mode: Int,
		factory: CursorFactory?,
		errorHandler: DatabaseErrorHandler?,
	): SQLiteDatabase = super.openOrCreateDatabase("widget-test-$name", mode, factory, errorHandler)

	override fun getSharedPreferences(name: String, mode: Int): SharedPreferences =
		super.getSharedPreferences("widget-test-$name", mode)
}
