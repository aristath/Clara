package clara.app.ui.screens

import androidx.compose.ui.test.ExperimentalTestApi
import androidx.compose.ui.test.StateRestorationTester
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.hasSetTextAction
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performTextInput
import androidx.compose.ui.test.performTextReplacement
import androidx.compose.ui.test.runComposeUiTest
import clara.app.system.data.ClaraRepository
import clara.app.ui.design.ClaraTheme
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class WorkspaceMutationRestorationInstrumentedTest {
	@OptIn(ExperimentalTestApi::class)
	@Test
	fun newFileDraftRestoresAndClosesOnlyAfterDurableQueueing() = runComposeUiTest {
		val source = FakeSystemSource(mapOf("files.list" to emptyWorkspace()), enqueueSuccess = false)
		val restoration = StateRestorationTester(this)
		restoration.setContent { ClaraTheme { FilesScreen(ClaraRepository(source)) } }

		waitUntil(timeoutMillis = 5_000) { onAllNodesWithText("New file").fetchSemanticsNodes().isNotEmpty() }
		onNodeWithText("New file").performClick()
		onNodeWithText("Name").performTextInput("draft.md")
		onNodeWithText("Initial contents").performTextInput("Durable body")
		runOnIdle {
			assertTrue(source.drafts.values.any { it.contains("draft.md") && it.contains("Durable body") })
		}
		restoration.emulateSaveAndRestore()

		onNode(hasText("draft.md") and hasSetTextAction()).assertIsDisplayed()
		onNode(hasText("Durable body") and hasSetTextAction()).assertIsDisplayed()
		onNodeWithText("Create").performClick()
		onNodeWithText("Could not save the creation locally. Try again.").assertIsDisplayed()
		onNodeWithText("New text file").assertIsDisplayed()
		runOnIdle { source.enqueueSuccess = true }
		onNodeWithText("Create").performClick()

		runOnIdle {
			assertEquals("file.create", source.enqueued.single().first)
			assertTrue(source.drafts.isEmpty())
		}
	}

	@OptIn(ExperimentalTestApi::class)
	@Test
	fun renameDraftRestoresAndClosesOnlyAfterDurableQueueing() = runComposeUiTest {
		val source = FakeSystemSource(mapOf("files.list" to workspaceWithFile()), enqueueSuccess = false)
		val restoration = StateRestorationTester(this)
		restoration.setContent { ClaraTheme { FilesScreen(ClaraRepository(source)) } }

		waitUntil(timeoutMillis = 5_000) { onAllNodesWithText("today.md").fetchSemanticsNodes().isNotEmpty() }
		onNodeWithContentDescription("Actions for today.md").performClick()
		onNodeWithText("Rename or move").performClick()
		onNode(hasText("today.md") and hasSetTextAction()).performTextReplacement("notes/tomorrow.md")
		runOnIdle { assertTrue(source.drafts.values.any { it == "notes/tomorrow.md" }) }
		restoration.emulateSaveAndRestore()

		onNode(hasText("notes/tomorrow.md") and hasSetTextAction()).assertIsDisplayed()
		onNodeWithText("Move").performClick()
		onNodeWithText("Could not save the rename locally. Try again.").assertIsDisplayed()
		onNodeWithText("Rename or move").assertIsDisplayed()
		runOnIdle { source.enqueueSuccess = true }
		onNodeWithText("Move").performClick()

		runOnIdle {
			assertEquals("file.rename", source.enqueued.single().first)
			assertTrue(source.drafts.isEmpty())
		}
	}

	@OptIn(ExperimentalTestApi::class)
	@Test
	fun deleteConfirmationRemainsUntilDurableQueueing() = runComposeUiTest {
		val source = FakeSystemSource(mapOf("files.list" to workspaceWithFile()), enqueueSuccess = false)
		setContent { ClaraTheme { FilesScreen(ClaraRepository(source)) } }

		waitUntil(timeoutMillis = 5_000) { onAllNodesWithText("today.md").fetchSemanticsNodes().isNotEmpty() }
		onNodeWithContentDescription("Actions for today.md").performClick()
		onNodeWithText("Delete").performClick()
		onNodeWithText("Delete", useUnmergedTree = true).performClick()
		onNodeWithText("Could not save the deletion locally. Try again.").assertIsDisplayed()
		onNodeWithText("Delete today.md?").assertIsDisplayed()
		runOnIdle { source.enqueueSuccess = true }
		onNodeWithText("Delete", useUnmergedTree = true).performClick()

		runOnIdle { assertEquals("file.delete", source.enqueued.single().first) }
	}

	@OptIn(ExperimentalTestApi::class)
	@Test
	fun creationDraftOpensAtomicallyKeepsCurrentInputVisibleAndProtectsDurableState() = runComposeUiTest {
		val source = FakeSystemSource(mapOf("files.list" to emptyWorkspace()), draftSaveSuccess = false)
		setContent { ClaraTheme { FilesScreen(ClaraRepository(source)) } }

		waitUntil(timeoutMillis = 5_000) { onAllNodesWithText("New file").fetchSemanticsNodes().isNotEmpty() }
		onNodeWithText("New file").performClick()
		onNodeWithText("Couldn’t open the creation form", substring = true).assertIsDisplayed()
		onNodeWithText("New text file").assertDoesNotExist()

		runOnIdle { source.draftSaveSuccess = true }
		onNodeWithText("New file").performClick()
		onNodeWithText("Name").performTextInput("durable.md")
		runOnIdle {
			assertTrue(source.drafts.values.any { it.contains("durable.md") })
			source.draftSaveSuccess = false
		}
		onNode(hasText("durable.md") and hasSetTextAction()).performTextReplacement("current-unsaved.md")
		onNodeWithText("Couldn’t save this creation draft locally", substring = true).assertIsDisplayed()
		onNode(hasText("current-unsaved.md") and hasSetTextAction()).assertIsDisplayed()

		onNodeWithText("Cancel").performClick()
		onNodeWithText("Couldn’t discard this creation draft locally", substring = true).assertIsDisplayed()
		onNodeWithText("New text file").assertIsDisplayed()
		runOnIdle {
			assertTrue(source.drafts.values.any { it.contains("durable.md") })
			assertTrue(source.loadDraft("file:create-active") != null)
		}
	}

	@OptIn(ExperimentalTestApi::class)
	@Test
	fun renameDraftOpensAtomicallyKeepsCurrentInputVisibleAndProtectsDurableState() = runComposeUiTest {
		val source = FakeSystemSource(mapOf("files.list" to workspaceWithFile()), draftSaveSuccess = false)
		setContent { ClaraTheme { FilesScreen(ClaraRepository(source)) } }

		waitUntil(timeoutMillis = 5_000) { onAllNodesWithText("today.md").fetchSemanticsNodes().isNotEmpty() }
		onNodeWithContentDescription("Actions for today.md").performClick()
		onNodeWithText("Rename or move").performClick()
		onNodeWithText("Couldn’t open the rename form", substring = true).assertIsDisplayed()

		runOnIdle { source.draftSaveSuccess = true }
		onNodeWithContentDescription("Actions for today.md").performClick()
		onNodeWithText("Rename or move").performClick()
		onNode(hasText("today.md") and hasSetTextAction()).performTextReplacement("notes/durable.md")
		runOnIdle {
			assertEquals("notes/durable.md", source.loadDraft("file:rename:today.md"))
			source.draftSaveSuccess = false
		}
		onNode(hasText("notes/durable.md") and hasSetTextAction()).performTextReplacement("current/unsaved.md")
		onNodeWithText("Couldn’t save this rename draft locally", substring = true).assertIsDisplayed()
		onNode(hasText("current/unsaved.md") and hasSetTextAction()).assertIsDisplayed()

		onNodeWithText("Cancel").performClick()
		onNodeWithText("Couldn’t discard this rename draft locally", substring = true).assertIsDisplayed()
		onNodeWithText("Rename or move").assertIsDisplayed()
		runOnIdle {
			assertEquals("notes/durable.md", source.loadDraft("file:rename:today.md"))
			assertTrue(source.loadDraft("file:rename-active") != null)
		}
	}
}

private fun emptyWorkspace() =
	buildJsonObject {
		put("path", "")
		put("parentPath", JsonNull)
		put("entries", buildJsonArray {})
	}

private fun workspaceWithFile() =
	buildJsonObject {
		put("path", "")
		put("parentPath", JsonNull)
		put(
			"entries",
			buildJsonArray {
				add(
					buildJsonObject {
						put("name", "today.md")
						put("path", "today.md")
						put("type", "file")
						put("sizeBytes", 5)
						put("extension", ".md")
						put("textLike", true)
						put("image", false)
					},
				)
			},
		)
	}
