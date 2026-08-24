package clara.app.ui.screens

import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test

class DiagnosticsScreenTest {
	@Test
	fun `parses runtime health memory disk and activity`() {
		val snapshot =
			parseDiagnostics(
				buildJsonObject {
					put("uptimeSeconds", 3660)
					put("llm", buildJsonObject { put("ok", true) })
					put("settings", buildJsonObject { put("defaultModel", "qwen") })
					put("mcp", buildJsonObject { put("configured", 2); put("connected", buildJsonArray { add(buildJsonObject {}) }) })
					put("disk", buildJsonObject { put("capacity", "40%"); put("available", "10G"); put("mount", "/") })
					put(
						"memory",
						buildJsonObject {
							put("chatEmbeddings", buildJsonObject { put("embeddings", 8); put("messages", 10); put("coverage", 80) })
						},
					)
				},
			)
		val activity =
			parseActivity(
				buildJsonObject {
					put(
						"events",
						buildJsonArray {
							add(
								buildJsonObject {
									put("seq", 4)
									put("ts", "2026-08-24T10:00:00Z")
									put("type", "chat.run.completed")
									put("event", buildJsonObject { put("scope", "chat"); put("status", "ok") })
								},
							)
						},
					)
				},
			)

		assertTrue(snapshot?.llmHealthy == true)
		assertEquals(1, snapshot?.mcpConnected)
		assertEquals(80, snapshot?.embeddingCoverage)
		assertEquals("chat.run.completed", activity.single().type)
		assertEquals("ok", activity.single().detail)
	}

	@Test
	fun `presents failed operations and reasons in human language`() {
		assertEquals("Create todo", failedOperationLabel("todo.create"))
		assertEquals("Save settings", failedOperationLabel("settings.update"))
		assertEquals("Custom action", failedOperationLabel("custom.action"))
		assertEquals("title required", failedChangeReason("  title\nrequired  "))
		assertEquals("Clara rejected this change", failedChangeReason("  "))
	}
}
