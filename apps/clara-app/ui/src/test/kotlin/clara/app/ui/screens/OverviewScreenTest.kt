package clara.app.ui.screens

import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonObject
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test
import java.time.LocalDateTime

class OverviewScreenTest {
	@Test
	fun `snapshot combines remote health with offline mirrored work`() {
		val activity =
			listOf(
				ActivityRow(3, "2026-08-24T12:00:00Z", "system.heartbeat", "system", "ok"),
				ActivityRow(2, "2026-08-24T11:59:00Z", "chat.finished", "chat", "done"),
			)
		val snapshot =
			buildOverviewSnapshot(
				profile = buildJsonObject { put("id", "user-1"); put("label", "User-1") },
				health = buildJsonObject { putJsonObject("llm") { put("ok", true) } },
				settings = buildJsonObject { put("defaultModel", "qwen") },
				todos =
					listOf(
						buildJsonObject { put("id", 1); put("title", "Ship app"); put("done", 0); putJsonObject("due_at") { put("year", 2026); put("month", 8); put("day", 24); put("hour", 9) } },
						buildJsonObject { put("id", 2); put("done", 1) },
						buildJsonObject { put("id", 4); put("title", "Archived"); put("done", 0); put("archived_at", 1); putJsonObject("due_at") { put("year", 2026); put("month", 8); put("day", 24) } },
					),
				events =
					listOf(
						buildJsonObject { put("id", 3); put("title", "Phone test"); putJsonObject("at") { put("year", 2026); put("month", 8); put("day", 25); put("hour", 10) } },
					),
				runs = listOf(buildJsonObject { put("id", "run-1"); put("ref_id", "session-1"); put("status", "running"); put("updated_at", 12) }),
				sessions = listOf(buildJsonObject { put("id", "session-1"); put("name", "Release work") }),
				activity = activity,
				now = LocalDateTime.of(2026, 8, 24, 12, 0),
			)

		assertEquals("User-1", snapshot.profileLabel)
		assertTrue(snapshot.llmHealthy == true)
		assertEquals(1, snapshot.openTodos)
		assertEquals(1, snapshot.dueTodos)
		assertEquals(1, snapshot.upcomingEvents)
		assertEquals("Ship app", snapshot.dueWork.single().title)
		assertEquals("Phone test", snapshot.nextEvents.single().title)
		assertEquals("Release work", snapshot.currentRun?.title)
		assertEquals("chat.finished", snapshot.latestActivity?.type)
	}

	@Test
	fun `date-only work stays due for the whole day`() {
		val snapshot =
			buildOverviewSnapshot(
				profile = null,
				health = null,
				settings = null,
				todos =
					listOf(
						buildJsonObject {
							put("id", 1)
							put("title", "Due today")
							put("done", false)
							putJsonObject("due_at") { put("year", 2026); put("month", 8); put("day", 25) }
						},
					),
				events = emptyList(),
				now = LocalDateTime.of(2026, 8, 25, 23, 0),
			)

		assertEquals(1, snapshot.dueTodos)
		assertEquals(false, snapshot.dueWork.single().overdue)
	}
}
