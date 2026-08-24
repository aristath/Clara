package clara.app.ui.screens

import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonObject
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test
import java.time.LocalDate

class OverviewScreenTest {
	@Test
	fun `snapshot combines remote health with offline mirrored work`() {
		val snapshot =
			buildOverviewSnapshot(
				profile = buildJsonObject { put("id", "user-1"); put("label", "User-1") },
				health = buildJsonObject { putJsonObject("llm") { put("ok", true) } },
				settings = buildJsonObject { put("defaultModel", "qwen") },
				todos =
					listOf(
						buildJsonObject { put("done", 0); putJsonObject("due_at") { put("year", 2026); put("month", 8); put("day", 24) } },
						buildJsonObject { put("done", 1) },
					),
				events =
					listOf(
						buildJsonObject { putJsonObject("at") { put("year", 2026); put("month", 8); put("day", 25) } },
					),
				today = LocalDate.of(2026, 8, 24),
			)

		assertEquals("User-1", snapshot.profileLabel)
		assertTrue(snapshot.llmHealthy == true)
		assertEquals(1, snapshot.openTodos)
		assertEquals(1, snapshot.dueTodos)
		assertEquals(1, snapshot.upcomingEvents)
	}
}
