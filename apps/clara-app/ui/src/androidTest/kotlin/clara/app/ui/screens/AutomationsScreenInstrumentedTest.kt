package clara.app.ui.screens

import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertTextContains
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.test.performSemanticsAction
import androidx.compose.ui.test.performTextReplacement
import androidx.compose.material3.Surface
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.text.AnnotatedString
import androidx.test.platform.app.InstrumentationRegistry
import androidx.test.uiautomator.UiDevice
import clara.app.system.data.ClaraDataSource
import clara.app.system.data.ClaraRepository
import clara.app.system.data.QueuedChange
import clara.app.system.data.QueuedChangeStatus
import clara.app.system.files.DownloadedFile
import clara.app.system.files.PendingUpload
import clara.app.system.files.RemoteFile
import clara.app.system.files.UploadResult
import clara.app.system.service.ConnectionSnapshot
import clara.app.ui.design.ClaraTheme
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test

class AutomationsScreenInstrumentedTest {
	@get:Rule
	val compose = createComposeRule()

	@Test
	fun rulesAreQuietStatementsAndArchivedRulesStayCollapsed() {
		val source = FakeAutomationSource(rules = listOf(json(rule()), json(rule(id = ARCHIVED_ID, name = "Old rule", archivedAt = 4))))
		compose.setContent { ClaraTheme { Surface(Modifier.fillMaxSize()) { AutomationsScreen(ClaraRepository(source)) } } }

		compose.onNodeWithText("Quiet hours").assertIsDisplayed()
		compose.onNodeWithText("When charging is connected, notify me").assertIsDisplayed()
		compose.onNodeWithText("Ask before acting · this phone").assertIsDisplayed()
		assertTrue(compose.onAllNodesWithText("Old rule").fetchSemanticsNodes().isEmpty())
		compose.onNodeWithText("Archived (1)").performClick()
		compose.onNodeWithText("Old rule").assertIsDisplayed()
		compose.onNodeWithContentDescription("Edit Quiet hours").performClick()
		compose.onNodeWithText("Edit rule").assertIsDisplayed()
		compose.onNodeWithText("Archive rule").performScrollTo().assertIsDisplayed()
	}

	@Test
	fun togglesAndRunDecisionsUseDurableAutomationOperations() {
		val source =
			FakeAutomationSource(
				rules = listOf(json(rule())),
				runs = listOf(json(run())),
			)
		compose.setContent { ClaraTheme { AutomationsScreen(ClaraRepository(source)) } }

		compose.onNodeWithContentDescription("Disable Quiet hours").performClick()
		compose.runOnIdle {
			assertEquals("automation.rule.update", source.queued.single().operation)
			assertEquals("7", source.queued.single().payload["expected_revision"].toString())
		}
		source.queued.clear()
		compose.onNodeWithText("Activity").performClick()
		compose.onNodeWithText("Then notify me").assertIsDisplayed()
		compose.onNodeWithText("pending confirmation").assertIsDisplayed()
		compose.onNodeWithText("Approve").performClick()
		compose.runOnIdle {
			assertEquals("automation.run.approve", source.queued.single().operation)
			assertEquals(RUN_ID, source.queued.single().payload["id"]?.toString()?.trim('"'))
		}
	}

	@Test
	fun editorKeepsDraftsAndExplainsInvalidRulesBeforeQueueing() {
		val source = FakeAutomationSource()
		compose.setContent { ClaraTheme { AutomationsScreen(ClaraRepository(source)) } }

		compose.onNodeWithTag("Add automation").performClick()
		compose.onNodeWithTag("Automation name").performTextReplacement("Morning check")
		compose.onNodeWithTag("Save automation").performScrollTo().performClick()
		compose.onNodeWithText("Enter a notification title").performScrollTo().assertIsDisplayed()
		compose.runOnIdle {
			assertTrue(source.queued.isEmpty())
			assertTrue(source.drafts.values.single().contains("Morning check"))
		}
	}

	@Test
	fun systemBackAndEditorBackPreserveDraftsUntilExplicitDiscard() {
		val source = FakeAutomationSource()
		compose.setContent { ClaraTheme { AutomationsScreen(ClaraRepository(source)) } }

		compose.onNodeWithTag("Add automation").performClick()
		compose.onNodeWithTag("Automation name").performTextReplacement("Morning check")
		val device = UiDevice.getInstance(InstrumentationRegistry.getInstrumentation())
		device.pressBack() // Android gives the visible IME the first Back event.
		device.waitForIdle()
		device.pressBack()
		compose.onNodeWithTag("Add automation").assertIsDisplayed().performClick()
		compose.onNodeWithTag("Automation name").assertTextContains("Morning check")
		compose.onNodeWithContentDescription("Close automation editor").performClick()
		compose.onNodeWithTag("Add automation").performClick()
		compose.onNodeWithTag("Automation name").assertTextContains("Morning check")
		compose.onNodeWithText("Discard draft").performScrollTo().performClick()

		compose.runOnIdle { assertTrue(source.drafts.isEmpty()) }
		compose.onNodeWithTag("Add automation").assertIsDisplayed()
	}

	@Test
	fun validEditorSaveQueuesTheCompleteRuleContract() {
		val source = FakeAutomationSource()
		compose.setContent { ClaraTheme { AutomationsScreen(ClaraRepository(source)) } }

		compose.onNodeWithTag("Add automation").performClick()
		compose.onNodeWithTag("Automation name").performTextReplacement("Morning check")
		compose.onNodeWithTag("Title").performScrollTo().performTextReplacement("Good morning")
		compose.onNodeWithTag("Message").performScrollTo().performTextReplacement("Review the day")
		compose.onNodeWithTag("Save automation").performScrollTo().performClick()
		compose.runOnIdle {
			val write = source.queued.single()
			assertEquals("automation.rule.create", write.operation)
			assertEquals("\"Morning check\"", write.payload["name"].toString())
			assertEquals("\"notify\"", write.payload["action"]?.jsonObject?.get("kind").toString())
			assertTrue(source.drafts.isEmpty())
		}
	}

	@Test
	fun rejectedEditorSaveKeepsItsDraftVisibleAndRetryable() {
		val source = FakeAutomationSource(enqueueSuccess = false)
		compose.setContent { ClaraTheme { AutomationsScreen(ClaraRepository(source)) } }

		compose.onNodeWithTag("Add automation").performClick()
		compose.onNodeWithTag("Automation name").performTextReplacement("Morning retry")
		compose.onNodeWithTag("Title").performScrollTo().performTextReplacement("Good morning")
		compose.onNodeWithTag("Message").performScrollTo().performTextReplacement("Review the day")
		compose.onNodeWithTag("Save automation").performScrollTo().performClick()
		compose.onNodeWithText("Unable to queue change", substring = true).assertIsDisplayed()
		compose.runOnIdle {
			assertTrue(source.drafts.values.single().contains("Morning retry"))
			source.enqueueSuccess = true
		}

		compose.onNodeWithTag("Save automation").performScrollTo().performClick()
		compose.runOnIdle {
			assertEquals("automation.rule.create", source.queued.single().operation)
			assertTrue(source.drafts.isEmpty())
		}
	}

	@Test
	fun editorRejectsUnpersistedOpenTypingAndDiscard() {
		val source = FakeAutomationSource(draftSaveSuccess = false)
		compose.setContent { ClaraTheme { AutomationsScreen(ClaraRepository(source)) } }

		compose.onNodeWithTag("Add automation").performClick()
		compose.onNodeWithText("Couldn’t save this automation draft locally", substring = true).assertIsDisplayed()
		compose.onNodeWithTag("Add automation").assertIsDisplayed()

		compose.runOnIdle { source.draftSaveSuccess = true }
		compose.onNodeWithTag("Add automation").performClick()
		val durable = source.drafts.values.single()
		compose.runOnIdle { source.draftSaveSuccess = false }
		compose.onNodeWithTag("Automation name").performTextReplacement("must not appear")
		compose.onNodeWithText("Couldn’t save this automation draft locally", substring = true).performScrollTo().assertIsDisplayed()
		compose.runOnIdle { assertEquals(durable, source.drafts.values.single()) }

		compose.runOnIdle { source.draftSaveSuccess = true }
		compose.onNodeWithTag("Automation name").performSemanticsAction(SemanticsActions.SetText) {
			it(AnnotatedString("Durable rule"))
		}
		compose.runOnIdle {
			assertTrue(source.drafts.values.single().contains("Durable rule"))
			source.draftSaveSuccess = false
		}
		compose.onNodeWithText("Discard draft").performScrollTo().performClick()
		compose.onNodeWithText("Couldn’t discard this automation draft locally", substring = true).performScrollTo().assertIsDisplayed()
		compose.onNodeWithText("New rule").assertIsDisplayed()
		compose.runOnIdle { assertTrue(source.drafts.values.single().contains("Durable rule")) }
	}

	@Test
	fun failedChangesAreActionableWithoutHidingTheSyncedRule() {
		val failed =
			QueuedChange(
				"failed-1",
				"automation.rule.update",
				json("""{"id":"$RULE_ID","expected_revision":7,"name":"Other"}"""),
				QueuedChangeStatus.FAILED,
				1,
				"automation_revision_conflict",
			)
		val source = FakeAutomationSource(rules = listOf(json(rule())), initialQueued = listOf(failed))
		compose.setContent { ClaraTheme { AutomationsScreen(ClaraRepository(source)) } }

		compose.onNodeWithText("Quiet hours").assertIsDisplayed()
		compose.onNodeWithText("This rule changed elsewhere. Discard this change and edit the latest version.").assertIsDisplayed()
		compose.onNodeWithText("Discard").performClick()
		compose.runOnIdle { assertTrue(source.queued.isEmpty()) }
	}

	private fun json(value: String): JsonObject = Json.parseToJsonElement(value).jsonObject

	private fun rule(
		id: String = RULE_ID,
		name: String = "Quiet hours",
		archivedAt: Long? = null,
	): String =
		"""{"id":"$id","name":"$name","enabled":true,"scope":"device","trigger":{"kind":"charging","state":"connected"},"action":{"kind":"notify","title":"Ready","body":"Done"},"authority":"confirmation","cooldown_ms":0,"retention_days":90,"created_by":"user:user-1","created_at":1,"updated_at":2,"revision":7,"archived_at":${archivedAt ?: "null"},"last_fired_at":null}"""

	private fun run(): String =
		"""{"id":"$RUN_ID","rule_id":"$RULE_ID","rule_name":"Quiet hours","rule_revision":7,"scope":"device","trigger_event_id":"event-1","trigger_kind":"charging","trigger_payload":{"state":"connected"},"action":{"kind":"notify","title":"Ready","body":"Done"},"authority":"confirmation","status":"pending_confirmation","created_at":10,"completed_at":null,"result":null,"error":null}"""

	private class FakeAutomationSource(
		private val rules: List<JsonObject> = emptyList(),
		private val runs: List<JsonObject> = emptyList(),
		initialQueued: List<QueuedChange> = emptyList(),
		var enqueueSuccess: Boolean = true,
		var draftSaveSuccess: Boolean = true,
	) : ClaraDataSource {
		override val connection: StateFlow<ConnectionSnapshot> = MutableStateFlow(ConnectionSnapshot())
		override val revision: StateFlow<Long> = MutableStateFlow(0)
		val queued = initialQueued.toMutableList()
		val drafts = mutableMapOf<String, String>()

		override fun rows(entity: String): List<JsonObject> =
			when (entity) {
				"automationRules" -> rules
				"automationRuns" -> runs
				else -> emptyList()
			}

		override fun loadDraft(key: String): String? = drafts[key]
		override fun saveDraft(key: String, value: String?) {
			check(draftSaveSuccess) { "draft storage unavailable" }
			if (value == null) drafts.remove(key) else drafts[key] = value
		}
		override fun replaceDrafts(updates: Map<String, String?>): Boolean {
			if (!draftSaveSuccess) return false
			applyDraftUpdates(updates)
			return true
		}
		override fun enqueueWithDraftUpdates(
			op: String,
			payload: JsonObject,
			draftUpdates: Map<String, String?>,
		): Boolean {
			if (!enqueueSuccess || !draftSaveSuccess) return false
			queued += QueuedChange("key-${queued.size}", op, payload, QueuedChangeStatus.PENDING, 0, null)
			applyDraftUpdates(draftUpdates)
			return true
		}
		private fun applyDraftUpdates(updates: Map<String, String?>) {
			updates.forEach { (key, value) -> if (value == null) drafts.remove(key) else drafts[key] = value }
		}
		override fun loadSensitiveDraft(key: String): String? = null
		override fun saveSensitiveDraft(key: String, value: String?) = Unit
		override fun queuedChanges(operations: Set<String>): List<QueuedChange> = queued.filter { it.operation in operations }
		override fun discardFailedChange(idemKey: String): Boolean = queued.removeAll { it.idemKey == idemKey && it.status == QueuedChangeStatus.FAILED }
		override fun retryFailedChange(idemKey: String): Boolean {
			val index = queued.indexOfFirst { it.idemKey == idemKey && it.status == QueuedChangeStatus.FAILED }
			if (index < 0) return false
			queued[index] = queued[index].copy(status = QueuedChangeStatus.PENDING, attempts = 0, error = null)
			return true
		}

		override fun enqueue(op: String, payload: JsonObject): Boolean {
			if (!enqueueSuccess) return false
			queued += QueuedChange("key-${queued.size}", op, payload, QueuedChangeStatus.PENDING, 0, null)
			return true
		}

		override suspend fun rpc(method: String, params: JsonObject): JsonElement = buildJsonObject {}
		override suspend fun download(remote: RemoteFile, expectedSha256: String?): DownloadedFile = error("unused")
		override suspend fun upload(pending: PendingUpload, onProgress: (Long, Long) -> Unit): UploadResult = error("unused")
		override suspend fun cancelUpload(uploadId: String): clara.app.system.files.UploadCancellationOutcome =
			clara.app.system.files.UploadCancellationOutcome(clara.app.system.files.UploadCancellationState.CANCELLED)
		override fun close() = Unit
	}

	companion object {
		private const val RULE_ID = "10000000-0000-4000-8000-000000000001"
		private const val ARCHIVED_ID = "10000000-0000-4000-8000-000000000002"
		private const val RUN_ID = "20000000-0000-4000-8000-000000000001"
	}
}
