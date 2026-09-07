package clara.app.ui.screens

import clara.app.system.service.ConnectionSnapshot
import clara.app.system.data.FailedChange
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test

class DiagnosticsScreenTest {
	@Test
	fun `discarding a failed history replacement explains its dependent resend`() {
		assertEquals(
			"This removes the unapplied history change and its dependent edited resend. Clara's current data will stay as it is.",
			failedChangeDiscardMessage("session.replace"),
		)
		assertEquals(
			"This removes the unapplied phone change. Clara's current data will stay as it is.",
			failedChangeDiscardMessage("todo.update"),
		)
	}

	@Test
	fun `parses runtime health memory disk and activity`() {
		val snapshot =
			parseDiagnostics(
				buildJsonObject {
					put("core", buildJsonObject { put("version", "2026.8.24-core") })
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
		assertEquals("2026.8.24-core", snapshot?.coreVersion)
		assertEquals(1, snapshot?.mcpConnected)
		assertEquals(80, snapshot?.embeddingCoverage)
		assertEquals("chat.run.completed", activity.single().type)
		assertEquals("ok", activity.single().detail)
	}

	@Test
	fun `shows the capability parent or child in discovery activity`() {
		val activity =
			parseActivity(
				buildJsonObject {
					put(
						"events",
						buildJsonArray {
							add(
								buildJsonObject {
									put("seq", 5)
									put("type", "capability.discovery.started")
									put(
										"event",
										buildJsonObject {
											put("name", "capability_tool_reveal")
											put("parent", "mcp:search")
											put("tool", "mcp__search__web_search")
										},
									)
								},
							)
						},
					)
				},
			)

		assertEquals("capability_tool_reveal · mcp__search__web_search", activity.single().detail)
	}

	@Test
	fun `builds a useful report without sensitive diagnostics`() {
		val snapshot =
			DiagnosticsSnapshot(
				coreVersion = "2026.8.24-core",
				llmHealthy = true,
				model = "qwen",
				uptimeSeconds = 3660,
				mcpConnected = 1,
				mcpConfigured = 2,
				diskCapacity = "40%",
				diskAvailable = "10G",
				diskMount = "/secret/workspace",
				embeddings = 8,
				messages = 10,
				embeddingCoverage = 80,
			)

		val report =
			buildDiagnosticReport(
				"2026.8.24",
				ConnectionSnapshot(connected = true, route = "CLOUDFLARE", lastSyncAt = 1_700_000_000_000, user = "private-user"),
				snapshot,
			)

		assertTrue(report.contains("Android app: 2026.8.24"))
		assertTrue(report.contains("Clara Core: 2026.8.24-core"))
		assertTrue(report.contains("Route: Cloudflare tunnel"))
		assertTrue(report.contains("Tool servers: 1/2 connected"))
		assertTrue(!report.contains("private-user"))
		assertTrue(!report.contains("/secret/workspace"))
	}

	@Test
	fun `presents failed operations and reasons in human language`() {
		assertEquals("Create todo", failedOperationLabel("todo.create"))
		assertEquals("Save settings", failedOperationLabel("settings.update"))
		assertEquals("Remove message reaction", failedOperationLabel("message.reaction.clear"))
		assertEquals("Clear chat", failedOperationLabel("session.clear"))
		assertEquals("Replace chat history", failedOperationLabel("session.replace"))
		assertEquals("Change calendar ownership", failedOperationLabel("phone.calendar.demote"))
		assertEquals("Remove Android calendar copy", failedOperationLabel("phone.calendar.detach"))
		assertEquals("Custom action", failedOperationLabel("custom.action"))
		assertEquals("title required", failedChangeReason("  title\nrequired  "))
		assertEquals("Clara rejected this change", failedChangeReason("  "))
		assertEquals(
			"This item also changed in Clara. Review the conflict before choosing which version to keep.",
			failedChangeReason("todo_conflict"),
		)
		assertTrue(FailedChange("key", "todo.update", 1, "todo_conflict").isEntityConflict())
		assertEquals("due date", conflictFieldLabel("dueAt"))
	}
}
