package clara.app.ui.widget

import android.content.Intent
import android.view.View
import android.widget.FrameLayout
import android.widget.TextView
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import clara.app.system.sync.MirrorDb
import clara.app.ui.R
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import java.time.LocalDateTime

@RunWith(AndroidJUnit4::class)
class TodoWidgetProviderInstrumentedTest {
	private val context = ApplicationProvider.getApplicationContext<android.content.Context>()

	@Before
	fun resetMirror() {
		context.deleteDatabase(MirrorDb.NAME)
	}

	@After
	fun cleanMirror() {
		context.deleteDatabase(MirrorDb.NAME)
	}

	@Test
	fun widgetRendersMirrorRowsAndQueuesCompletion() {
		MirrorDb(context).use { db ->
			db.replaceRows(
				"todos",
				mapOf(
					"12" to
						buildJsonObject {
							put("id", 12)
							put("title", "Renew passport")
							put("done", false)
							put("priority", "high")
							put("sort_order", "1")
							put("due_at", """{"year":2099,"month":8,"day":26}""")
						}.toString(),
				),
			)
		}

		val root = TodoWidgetProvider.buildRemoteViews(context, LocalDateTime.of(2099, 8, 25, 9, 0)).apply(context, FrameLayout(context))
		assertEquals("Renew passport", root.findViewById<TextView>(R.id.todo_title_1).text.toString())
		assertEquals("TOMORROW", root.findViewById<TextView>(R.id.todo_due_1).text.toString())
		assertEquals(View.VISIBLE, root.findViewById<View>(R.id.todo_row_1).visibility)

		TodoWidgetProvider().onReceive(
			context,
			Intent(context, TodoWidgetProvider::class.java)
				.setAction(TodoWidgetProvider.ACTION_COMPLETE)
				.putExtra(TodoWidgetProvider.EXTRA_TODO_ID, 12),
		)

		MirrorDb(context).use { db ->
			val write = db.pendingOutbox().single()
			assertEquals("todo.update", write.op)
			assertTrue(write.payload.contains("\"id\":12"))
			assertTrue(write.payload.contains("\"done\":true"))
		}
	}
}
