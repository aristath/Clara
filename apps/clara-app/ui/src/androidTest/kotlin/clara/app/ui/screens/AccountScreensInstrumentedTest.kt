package clara.app.ui.screens

import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithText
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
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test

class AccountScreensInstrumentedTest {
	@get:Rule
	val compose = createComposeRule()

	@Test
	fun overviewShowsRemoteHealthAndMirroredWork() {
		val source =
			FakeAccountSource(
				rpc =
					mapOf(
						"profile.get" to buildJsonObject { put("id", "user-1"); put("label", "User-1") },
						"health.get" to buildJsonObject { put("llm", buildJsonObject { put("ok", true) }) },
						"settings.get" to buildJsonObject { put("defaultModel", "qwen") },
					),
				rows = mapOf("todos" to listOf(buildJsonObject { put("done", 0) })),
			)
		val repository = ClaraRepository(source)
		compose.setContent { ClaraTheme { OverviewScreen(repository) } }

		compose.waitUntil(5_000) { compose.onAllNodesWithText("Hello, User-1").fetchSemanticsNodes().isNotEmpty() }
		compose.onNodeWithText("Healthy").assertIsDisplayed()
		compose.onNodeWithText("1 open").assertIsDisplayed()
	}

	@Test
	fun profileSaveUsesTheOfflineSafeMutationPath() {
		val versions = buildJsonObject { put("versions", buildJsonArray {}) }
		val source =
			FakeAccountSource(
				rpc =
					mapOf(
						"profile.get" to buildJsonObject { put("id", "user-1"); put("label", "User-1"); put("pinConfigured", true) },
						"identity.get" to buildJsonObject { put("soul", "Clara"); put("user", "User-1") },
						"identity.versions:soul" to versions,
						"identity.versions:user" to versions,
					),
			)
		val repository = ClaraRepository(source)
		compose.setContent { ClaraTheme { ProfileScreen(repository) } }

		compose.waitUntil(5_000) { compose.onAllNodesWithText("Save account").fetchSemanticsNodes().isNotEmpty() }
		compose.onNodeWithText("Save account").performClick()
		compose.runOnIdle { assertEquals("profile.update", source.enqueued.single().first) }
		compose.onNodeWithText("Saved for sync").assertIsDisplayed()
	}
}

private class FakeAccountSource(
	private val rpc: Map<String, JsonElement>,
	private val rows: Map<String, List<JsonObject>> = emptyMap(),
) : ClaraDataSource {
	override val connection: StateFlow<ConnectionSnapshot> = MutableStateFlow(ConnectionSnapshot())
	override val revision: StateFlow<Long> = MutableStateFlow(0)
	val enqueued = mutableListOf<Pair<String, JsonObject>>()

	override fun rows(entity: String): List<JsonObject> = rows[entity].orEmpty()
	override fun loadDraft(key: String): String? = null
	override fun saveDraft(key: String, value: String?) = Unit

	override fun enqueue(op: String, payload: JsonObject): Boolean {
		enqueued += op to payload
		return true
	}

	override suspend fun rpc(method: String, params: JsonObject): JsonElement {
		val target = params["target"]?.toString()?.trim('"')
		return rpc[if (target == null) method else "$method:$target"] ?: error("missing fake $method")
	}

	override suspend fun download(remote: RemoteFile, expectedSha256: String?): DownloadedFile = error("unused")
	override suspend fun upload(pending: PendingUpload, onProgress: (Long, Long) -> Unit): UploadResult = error("unused")
	override suspend fun cancelUpload(uploadId: String) = Unit

	override fun close() = Unit
}
