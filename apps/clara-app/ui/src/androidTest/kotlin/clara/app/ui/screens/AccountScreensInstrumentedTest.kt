package clara.app.ui.screens

import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.hasScrollAction
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.test.performTouchInput
import androidx.compose.ui.test.swipeUp
import clara.app.system.data.ClaraDataSource
import clara.app.system.files.DownloadedFile
import clara.app.system.files.PendingUpload
import clara.app.system.files.RemoteFile
import clara.app.system.files.UploadResult
import clara.app.system.data.ClaraRepository
import clara.app.system.service.ConnectionSnapshot
import clara.app.system.sync.LOCAL_IDENTITY_CONTENT
import clara.app.ui.design.ClaraTheme
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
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
						"activity.list" to buildJsonObject { put("events", buildJsonArray {}) },
					),
				rows =
					mapOf(
						"todos" to
							listOf(
								buildJsonObject {
									put("id", 1)
									put("title", "Test the phone")
									put("done", 0)
									put("due_at", buildJsonObject { put("year", 2020); put("month", 1); put("day", 1) })
								},
							),
						"events" to
							listOf(
								buildJsonObject {
									put("id", 2)
									put("title", "Release check")
									put("at", buildJsonObject { put("year", 2099); put("month", 1); put("day", 1) })
								},
							),
						"runs" to listOf(buildJsonObject { put("id", "run-1"); put("ref_id", "session-1"); put("status", "running"); put("updated_at", 1) }),
						"sessions" to listOf(buildJsonObject { put("id", "session-1"); put("name", "Sprint planning") }),
					),
			)
		val repository = ClaraRepository(source)
		var openedChat: String? = null
		var openedTodos = false
		var openedCalendar = false
		compose.setContent {
			ClaraTheme {
				OverviewScreen(
					repository,
					onOpenChat = { openedChat = it },
					onOpenCalendar = { openedCalendar = true },
					onOpenTodos = { openedTodos = true },
				)
			}
		}

		compose.waitUntil(5_000) { compose.onAllNodesWithText("Hello, User-1").fetchSemanticsNodes().isNotEmpty() }
		compose.onNodeWithText("Clara is ready").assertIsDisplayed()
		compose.onNodeWithText("Sprint planning").performClick()
		compose.onNodeWithText("All todos").performScrollTo().performClick()
		compose.onNodeWithText("Calendar").performScrollTo().performClick()
		compose.onNodeWithText("Test the phone").performScrollTo().assertIsDisplayed()
		compose.onNodeWithText("Release check").performScrollTo().assertIsDisplayed()
		compose.runOnIdle {
			assertEquals("session-1", openedChat)
			assertTrue(openedTodos)
			assertTrue(openedCalendar)
		}
	}

	@Test
	fun profileSaveUsesTheOfflineSafeMutationPath() {
		val versions =
			buildJsonObject {
				put(
					"versions",
					buildJsonArray {
						add(buildJsonObject { put("version", 1); put("content", "Earlier identity"); put("updatedAt", 1) })
					},
				)
			}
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
		compose.runOnIdle {
			assertEquals("profile.update", source.enqueued.single().first)
			assertEquals(1, source.sensitiveTransactions.size)
		}
		compose.onNodeWithText("Saved for sync").assertIsDisplayed()

		compose.onNodeWithText("Save identity").performScrollTo().performClick()
		compose.onNodeWithText("Version history").performScrollTo()
		compose.onNode(hasScrollAction()).performTouchInput { swipeUp() }
		compose.onNodeWithText("Restore").performClick()
		compose.runOnIdle {
			assertEquals(listOf("profile.update", "identity.update", "identity.restore"), source.enqueued.map { it.first })
			assertEquals(3, source.sensitiveTransactions.size)
			assertEquals("Earlier identity", source.enqueued.last().second[LOCAL_IDENTITY_CONTENT]?.toString()?.trim('"'))
		}
	}
}

private class FakeAccountSource(
	private val rpc: Map<String, JsonElement>,
	private val rows: Map<String, List<JsonObject>> = emptyMap(),
) : ClaraDataSource {
	override val connection: StateFlow<ConnectionSnapshot> = MutableStateFlow(ConnectionSnapshot())
	override val revision: StateFlow<Long> = MutableStateFlow(0)
	val enqueued = mutableListOf<Pair<String, JsonObject>>()
	val sensitiveTransactions = mutableListOf<Map<String, String?>>()

	override fun rows(entity: String): List<JsonObject> = rows[entity].orEmpty()
	override fun loadDraft(key: String): String? = null
	override fun saveDraft(key: String, value: String?) = Unit
	override fun loadSensitiveDraft(key: String): String? = null
	override fun saveSensitiveDraft(key: String, value: String?) = Unit
	override fun replaceSensitiveDrafts(updates: Map<String, String?>): Boolean = true

	override fun enqueueWithSensitiveDraftUpdates(
		op: String,
		payload: JsonObject,
		draftUpdates: Map<String, String?>,
	): Boolean {
		sensitiveTransactions += draftUpdates.toMap()
		return enqueue(op, payload)
	}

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
	override suspend fun cancelUpload(uploadId: String): clara.app.system.files.UploadCancellationOutcome =
		clara.app.system.files.UploadCancellationOutcome(clara.app.system.files.UploadCancellationState.CANCELLED)

	override fun close() = Unit
}
