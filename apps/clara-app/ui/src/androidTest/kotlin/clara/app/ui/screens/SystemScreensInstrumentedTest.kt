package clara.app.ui.screens

import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import clara.app.system.data.ClaraDataSource
import clara.app.system.files.DownloadedFile
import clara.app.system.files.PendingUpload
import clara.app.system.files.RemoteFile
import clara.app.system.files.UploadResult
import clara.app.system.data.ClaraRepository
import clara.app.system.service.ConnectionSnapshot
import clara.app.ui.design.ClaraTheme
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Rule
import org.junit.Test

class SystemScreensInstrumentedTest {
	@get:Rule
	val compose = createComposeRule()

	@Test
	fun connectListsAndRevokesAPairedDevice() {
		val source =
			FakeSystemSource(
				mapOf(
					"connect.status" to
						buildJsonObject {
							put("enabled", true)
							put("port", 4100)
							put("rungs", buildJsonArray { add(JsonPrimitive("lan")); add(JsonPrimitive("tor")) })
						},
					"connect.devices" to
						buildJsonObject {
							put(
								"devices",
								buildJsonArray {
									add(
										buildJsonObject {
											put("id", 7)
											put("label", "Nothing Phone")
											put("user", "user-1")
											put("pubkey", "key")
											put("createdAt", 1)
											put("revoked", false)
											put("hasFcmToken", false)
										},
									)
								},
							)
						},
				),
			)
		val repository = ClaraRepository(source)
		var unpaired = false
		compose.setContent { ClaraTheme { ConnectScreen(repository) { unpaired = true } } }

		compose.waitUntil(5_000) { compose.onAllNodesWithText("Nothing Phone").fetchSemanticsNodes().isNotEmpty() }
		compose.onNodeWithContentDescription("Revoke Nothing Phone").performClick()
		compose.onNodeWithText("Revoke", useUnmergedTree = true).performClick()
		compose.runOnIdle {
			assertEquals("device.revoke", source.enqueued.single().first)
			assertFalse(unpaired)
		}
		compose.onNodeWithText("Revocation queued").assertIsDisplayed()
	}

	@Test
	fun diagnosticsCanQueueChatMemoryIndexing() {
		val diagnostics =
			buildJsonObject {
				put("uptimeSeconds", 60)
				put("llm", buildJsonObject { put("ok", true) })
				put("settings", buildJsonObject { put("defaultModel", "qwen") })
				put("mcp", buildJsonObject { put("configured", 0); put("connected", buildJsonArray {}) })
				put("disk", buildJsonObject { put("capacity", "10%"); put("available", "90G"); put("mount", "/") })
				put("memory", buildJsonObject { put("chatEmbeddings", buildJsonObject { put("coverage", 50); put("embeddings", 5); put("messages", 10) }) })
			}
		val source =
			FakeSystemSource(
				mapOf(
					"diagnostics.get" to diagnostics,
					"activity.list" to buildJsonObject { put("events", buildJsonArray {}) },
				),
			)
		val repository = ClaraRepository(source)
		compose.setContent { ClaraTheme { DiagnosticsScreen(repository) } }

		compose.waitUntil(5_000) { compose.onAllNodesWithText("50% indexed").fetchSemanticsNodes().isNotEmpty() }
		compose.onNodeWithText("Index missing chat memory").performClick()
		compose.runOnIdle { assertEquals("chatEmbeddings.index", source.enqueued.single().first) }
		compose.onNodeWithText("Chat indexing queued").assertIsDisplayed()
	}
}

private class FakeSystemSource(
	private val rpcValues: Map<String, JsonElement>,
) : ClaraDataSource {
	override val connection: StateFlow<ConnectionSnapshot> = MutableStateFlow(ConnectionSnapshot(connected = true, route = "TOR"))
	override val revision: StateFlow<Long> = MutableStateFlow(0)
	val enqueued = mutableListOf<Pair<String, JsonObject>>()

	override fun rows(entity: String): List<JsonObject> = emptyList()
	override fun loadDraft(key: String): String? = null
	override fun saveDraft(key: String, value: String?) = Unit

	override fun enqueue(op: String, payload: JsonObject): Boolean {
		enqueued += op to payload
		return true
	}

	override suspend fun rpc(method: String, params: JsonObject): JsonElement = rpcValues[method] ?: error("missing $method")

	override suspend fun download(remote: RemoteFile, expectedSha256: String?): DownloadedFile = error("unused")
	override suspend fun upload(pending: PendingUpload, onProgress: (Long, Long) -> Unit): UploadResult = error("unused")
	override suspend fun cancelUpload(uploadId: String) = Unit

	override fun close() = Unit
}
