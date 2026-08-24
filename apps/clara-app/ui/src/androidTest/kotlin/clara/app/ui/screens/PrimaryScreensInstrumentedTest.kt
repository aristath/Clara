package clara.app.ui.screens

import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.hasSetTextAction
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithContentDescription
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performTextInput
import androidx.compose.ui.test.performTextReplacement
import clara.app.system.chat.ChatController
import clara.app.system.chat.ChatMsg
import clara.app.system.chat.ChatPart
import clara.app.system.chat.ChatSession
import clara.app.system.data.ClaraDataSource
import clara.app.system.data.ClaraRepository
import clara.app.system.files.DownloadedFile
import clara.app.system.files.PendingUpload
import clara.app.system.files.RemoteFile
import clara.app.system.files.UploadResult
import clara.app.system.service.ConnectionSnapshot
import clara.app.ui.design.ClaraTheme
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import java.time.LocalDateTime

class PrimaryScreensInstrumentedTest {
	@get:Rule
	val compose = createComposeRule()

	@Test
	fun chatRendersStructuredContentAndQueuesConversationActions() {
		val source = FakePrimarySource(rpc = mapOf("agents.list" to buildJsonArray {}))
		val controller =
			FakeChatController(
				messages =
					listOf(
						ChatMsg(
							id = "42",
							role = "assistant",
							content = "Here is the result",
							createdAt = 1,
							parts =
								listOf(
									ChatPart.Image("asset-1", "diagram.png", "image/png", "Diagram"),
									ChatPart.Tool("search", "query: clara", result = false, error = false),
								),
						),
					),
			)
		compose.setContent { ClaraTheme { ChatSurface(ClaraRepository(source), controller) } }

		compose.onNodeWithText("Here is the result").assertIsDisplayed()
		compose.onNodeWithText("Image · diagram.png").assertIsDisplayed()
		compose.onNodeWithText("Used · search").performClick()
		compose.onNodeWithText("query: clara").assertIsDisplayed()
		compose.onNodeWithContentDescription("Helpful").performClick()
		compose.onNodeWithText("Message Clara…").performTextInput("Follow up")
		compose.onNodeWithContentDescription("Send message").performClick()

		compose.onNodeWithContentDescription("Chat actions").performClick()
		compose.onNodeWithText("Rename").performClick()
		compose.onNode(hasText("Project") and hasSetTextAction()).performTextReplacement("Field notes")
		compose.onNodeWithText("Save").performClick()

		compose.runOnIdle {
			assertEquals(listOf("Follow up"), controller.sent)
			assertEquals(listOf("message.react", "session.rename"), source.enqueued.map { it.first })
			assertEquals("Field notes", source.enqueued.last().second["name"]?.toString()?.trim('"'))
		}
	}

	@Test
	fun runningChatCanBeSteeredStoppedAndCompacted() {
		val source =
			FakePrimarySource(
				rpc = mapOf("agents.list" to buildJsonArray {}),
				rows =
					mapOf(
						"runs" to listOf(buildJsonObject { put("ref_id", "session-1"); put("status", "running") }),
					),
			)
		val controller = FakeChatController()
		compose.setContent { ClaraTheme { ChatSurface(ClaraRepository(source), controller) } }

		compose.onNodeWithText("Steer Clara…").performTextInput("Check the source")
		compose.onNodeWithContentDescription("Steer Clara").performClick()
		compose.onNodeWithContentDescription("Stop Clara").performClick()
		compose.onNodeWithContentDescription("Chat actions").performClick()
		compose.onNodeWithText("Compact history").performClick()

		compose.runOnIdle {
			assertEquals(listOf("chat.steer", "chat.stop", "session.compact"), source.enqueued.map { it.first })
			assertEquals("Check the source", source.enqueued.first().second["content"]?.toString()?.trim('"'))
		}
	}

	@Test
	fun calendarCreatesEditsDeletesAndNavigatesEvents() {
		val start = LocalDateTime.now().plusDays(2).withHour(10).withMinute(30).withSecond(0).withNano(0)
		val source = FakePrimarySource(rows = mapOf("events" to listOf(eventRow(start))))
		compose.setContent { ClaraTheme { CalendarScreen(ClaraRepository(source)) } }

		compose.onNodeWithText("Planning").assertIsDisplayed()
		compose.onNodeWithText("Month").performClick()
		compose.onNodeWithContentDescription("Next month").performClick()
		compose.onNodeWithText("Agenda").performClick()

		compose.onNodeWithContentDescription("Add event").performClick()
		compose.onNodeWithText("Title").performTextInput("Review")
		compose.onNodeWithContentDescription("Change time zone from ${java.time.ZoneId.systemDefault().id}").performClick()
		compose.onNodeWithText("Search cities or regions").performTextInput("UTC")
		compose.onNodeWithContentDescription("Use time zone UTC").performClick()
		compose.onNodeWithText("Save").performClick()

		compose.onNodeWithContentDescription("Edit Planning").performClick()
		compose.onNode(hasText("Planning") and hasSetTextAction()).performTextReplacement("Planning updated")
		compose.onNodeWithText("Save").performClick()

		compose.onNodeWithContentDescription("Delete Planning").performClick()
		compose.onNodeWithText("Delete", useUnmergedTree = true).performClick()

		compose.runOnIdle {
			assertEquals(listOf("event.create", "event.update", "event.delete"), source.enqueued.map { it.first })
			assertEquals("Review", source.enqueued.first().second["title"]?.toString()?.trim('"'))
			assertEquals("UTC", source.enqueued.first().second["at"]?.jsonObject?.get("timeZone")?.toString()?.trim('"'))
			assertEquals(7, source.enqueued.last().second["id"]?.toString()?.toInt())
		}
	}

	@Test
	fun todosCreateCompleteReorderEditAndDeleteWithDependencies() {
		val source = FakePrimarySource(rows = mapOf("todos" to todoRows()))
		compose.setContent { ClaraTheme { TodosScreen(ClaraRepository(source)) } }

		compose.onNodeWithText("After Foundation").assertIsDisplayed()
		compose.onAllNodesWithContentDescription("Move up")[1].performClick()
		compose.onNodeWithContentDescription("Edit Dependent").performClick()
		compose.onNode(hasText("Dependent") and hasSetTextAction()).performTextReplacement("Dependent updated")
		compose.onNodeWithText("Save").performClick()

		compose.onNodeWithContentDescription("Delete Dependent").performClick()
		compose.onNodeWithText("Delete", useUnmergedTree = true).performClick()

		compose.onNodeWithContentDescription("Add todo").performClick()
		compose.onNodeWithText("Title").performTextInput("Ship app")
		compose.onNodeWithText("high").performClick()
		compose.onNodeWithContentDescription("Depends on Foundation").performClick()
		compose.onNodeWithText("Save").performClick()

		compose.runOnIdle {
			assertEquals(
				listOf("todo.update", "todo.update", "todo.update", "todo.delete", "todo.create"),
				source.enqueued.map { it.first },
			)
			val created = source.enqueued.last().second
			assertEquals("Ship app", created["title"]?.toString()?.trim('"'))
			assertEquals("high", created["priority"]?.toString()?.trim('"'))
			assertTrue(created["dependencyIds"].toString().contains("1"))
		}
	}
}

private class FakeChatController(
	private val messages: List<ChatMsg> = emptyList(),
) : ChatController {
	override var activeSessionId: String? = "session-1"
	val sent = mutableListOf<String>()
	private var draftValue = ""

	override fun onChange(block: () -> Unit): () -> Unit = {}
	override fun setActiveSession(id: String?) { activeSessionId = id }
	override fun newChat() { activeSessionId = null }
	override fun sessions(): List<ChatSession> = listOf(ChatSession("session-1", "Project", 1))
	override fun messages(): List<ChatMsg> = messages
	override fun send(text: String) { sent += text }
	override fun draft(): String = draftValue
	override fun updateDraft(value: String) { draftValue = value }
	override fun attach(): () -> Unit = {}
}

private class FakePrimarySource(
	private val rpc: Map<String, JsonElement> = emptyMap(),
	private val rows: Map<String, List<JsonObject>> = emptyMap(),
) : ClaraDataSource {
	override val connection: StateFlow<ConnectionSnapshot> = MutableStateFlow(ConnectionSnapshot(connected = true, route = "LAN_V4"))
	override val revision: StateFlow<Long> = MutableStateFlow(0)
	val enqueued = mutableListOf<Pair<String, JsonObject>>()

	override fun rows(entity: String): List<JsonObject> = rows[entity].orEmpty()
	override fun loadDraft(key: String): String? = null
	override fun saveDraft(key: String, value: String?) = Unit
	override fun enqueue(op: String, payload: JsonObject): Boolean = true.also { enqueued += op to payload }
	override suspend fun rpc(method: String, params: JsonObject): JsonElement = rpc[method] ?: error("missing $method")
	override suspend fun download(remote: RemoteFile, expectedSha256: String?): DownloadedFile = error("unused")
	override suspend fun upload(pending: PendingUpload, onProgress: (Long, Long) -> Unit): UploadResult = error("unused")
	override suspend fun cancelUpload(uploadId: String) = Unit
	override fun close() = Unit
}

private fun eventRow(start: LocalDateTime): JsonObject =
	buildJsonObject {
		put("id", 7)
		put("title", "Planning")
		put("description", "Plan the release")
		put("allDay", false)
		put("duration", "PT1H")
		put("at", buildJsonObject {
			put("year", start.year); put("month", start.monthValue); put("day", start.dayOfMonth)
			put("hour", start.hour); put("minute", start.minute)
			put("timeZone", "Europe/Athens")
		})
		put("metadata", buildJsonObject { put("location", "Studio") })
	}

private fun todoRows(): List<JsonObject> =
	listOf(
		buildJsonObject {
			put("id", 1); put("title", "Foundation"); put("description", "First")
			put("done", false); put("priority", "normal"); put("sortOrder", "1")
			put("tags", buildJsonArray {}); put("dependencyIds", buildJsonArray {})
		},
		buildJsonObject {
			put("id", 2); put("title", "Dependent"); put("description", "Second")
			put("done", false); put("priority", "high"); put("sortOrder", "2")
			put("tags", buildJsonArray { add(JsonPrimitive("release")) })
			put("dependencyIds", buildJsonArray { add(JsonPrimitive(1)) })
		},
	)
