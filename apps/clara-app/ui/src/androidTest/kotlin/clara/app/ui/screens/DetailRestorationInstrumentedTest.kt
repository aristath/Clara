package clara.app.ui.screens

import androidx.compose.ui.test.ExperimentalTestApi
import androidx.compose.ui.test.StateRestorationTester
import androidx.compose.ui.test.hasSetTextAction
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performTextReplacement
import androidx.compose.ui.test.runComposeUiTest
import clara.app.system.data.ClaraRepository
import clara.app.ui.design.ClaraTheme
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Test

class DetailRestorationInstrumentedTest {
	@OptIn(ExperimentalTestApi::class)
	@Test
	fun openFileAndDraftSurviveSavedStateRestoration() = runComposeUiTest {
		val listing = buildJsonObject {
			put("path", "")
			put("parentPath", JsonNull)
			put("entries", buildJsonArray { add(buildJsonObject {
				put("name", "today.md"); put("path", "today.md"); put("type", "file"); put("sizeBytes", 5)
				put("extension", ".md"); put("textLike", true); put("image", false)
			}) })
		}
		val content = buildJsonObject {
			put("path", "today.md"); put("name", "today.md"); put("sizeBytes", 5); put("updatedAt", "now")
			put("mimeType", "text/plain"); put("textLike", true); put("image", false); put("content", "Today"); put("truncated", false)
		}
		val source = FakeSystemSource(mapOf("files.list" to listing, "files.read" to content))
		val repository = ClaraRepository(source)
		val restoration = StateRestorationTester(this)
		restoration.setContent { ClaraTheme { FilesScreen(repository) } }

		waitUntil(timeoutMillis = 5_000) { onAllNodesWithText("today.md").fetchSemanticsNodes().isNotEmpty() }
		onNodeWithText("today.md").performClick()
		waitUntil(timeoutMillis = 5_000) { onAllNodesWithText("Today").fetchSemanticsNodes().isNotEmpty() }
		onNode(hasText("Today") and hasSetTextAction()).performTextReplacement("Restored file draft")
		runOnIdle { assertEquals("Restored file draft", source.loadDraft("file:today.md")) }
		restoration.emulateSaveAndRestore()

		onNode(hasText("Restored file draft") and hasSetTextAction()).assertExists()
		onNodeWithText("@/today.md").assertExists()
	}

	@OptIn(ExperimentalTestApi::class)
	@Test
	fun fileDetailOpensAtomicallyKeepsCurrentInputVisibleAndProtectsItsLastDurableDraft() = runComposeUiTest {
		val listing = buildJsonObject {
			put("path", "")
			put("parentPath", JsonNull)
			put("entries", buildJsonArray { add(buildJsonObject {
				put("name", "today.md"); put("path", "today.md"); put("type", "file"); put("sizeBytes", 5)
				put("extension", ".md"); put("textLike", true); put("image", false)
			}) })
		}
		val content = buildJsonObject {
			put("path", "today.md"); put("name", "today.md"); put("sizeBytes", 5); put("updatedAt", "now")
			put("mimeType", "text/plain"); put("textLike", true); put("image", false); put("content", "Today"); put("truncated", false)
		}
		val source =
			FakeSystemSource(
				mapOf("files.list" to listing, "files.read" to content),
				enqueueSuccess = false,
				draftSaveSuccess = false,
			)
		setContent { ClaraTheme { FilesScreen(ClaraRepository(source)) } }

		waitUntil(timeoutMillis = 5_000) { onAllNodesWithText("today.md").fetchSemanticsNodes().isNotEmpty() }
		onNodeWithText("today.md").performClick()
		onNodeWithText("Couldn’t open this file", substring = true).assertExists()
		onNodeWithContentDescription("Back to files").assertDoesNotExist()

		runOnIdle { source.draftSaveSuccess = true }
		onNodeWithText("today.md").performClick()
		waitUntil(timeoutMillis = 5_000) { onAllNodesWithText("Today").fetchSemanticsNodes().isNotEmpty() }
		onNode(hasText("Today") and hasSetTextAction()).performTextReplacement("Durable file")
		runOnIdle {
			assertEquals("Durable file", source.loadDraft("file:today.md"))
			source.draftSaveSuccess = false
		}
		onNode(hasText("Durable file") and hasSetTextAction()).performTextReplacement("Current unsaved file")
		onNodeWithText("Couldn’t save this file draft locally", substring = true).assertExists()
		onNode(hasText("Current unsaved file") and hasSetTextAction()).assertExists()

		onNodeWithContentDescription("Back to files").performClick()
		onNodeWithText("Couldn’t close this file", substring = true).assertExists()
		onNodeWithContentDescription("Back to files").assertExists()
		runOnIdle { source.draftSaveSuccess = true }
		onNodeWithText("Save to Clara").performClick()
		onNodeWithText("Unable to queue change and update drafts").assertExists()
		runOnIdle {
			assertEquals("Durable file", source.loadDraft("file:today.md"))
			source.enqueueSuccess = true
		}
		onNodeWithText("Save to Clara").performClick()
		runOnIdle {
			assertEquals("file.write", source.enqueued.single().first)
			assertEquals(null, source.loadDraft("file:today.md"))
			assertEquals("today.md", source.loadDraft("file:active-detail"))
		}
	}

	@OptIn(ExperimentalTestApi::class)
	@Test
	fun selectedArtifactSurvivesSavedStateRestoration() = runComposeUiTest {
		val artifact = buildJsonObject {
			put("id", "asset-1"); put("filename", "garden.png"); put("mimeType", "image/png"); put("sizeBytes", 1200)
			put("width", 800); put("height", 600); put("source", "chat"); put("createdAt", 1)
		}
		val source = FakeSystemSource(mapOf("assets.list" to buildJsonArray { add(artifact) }, "assets.get" to artifact))
		val repository = ClaraRepository(source)
		val restoration = StateRestorationTester(this)
		restoration.setContent { ClaraTheme { ArtifactsScreen(repository) } }

		waitUntil(timeoutMillis = 5_000) { onAllNodesWithText("garden.png").fetchSemanticsNodes().isNotEmpty() }
		onNodeWithText("garden.png").performClick()
		onNodeWithText("800 × 600 px").assertExists()
		restoration.emulateSaveAndRestore()

		onNodeWithText("800 × 600 px").assertExists()
		onNodeWithContentDescription("Back to artifacts").assertExists()
	}

	@OptIn(ExperimentalTestApi::class)
	@Test
	fun artifactDetailRejectsUnpersistedOpenAndClose() = runComposeUiTest {
		val artifact = buildJsonObject {
			put("id", "asset-1"); put("filename", "garden.png"); put("mimeType", "image/png"); put("sizeBytes", 1200)
			put("width", 800); put("height", 600); put("source", "chat"); put("createdAt", 1)
		}
		val source =
			FakeSystemSource(
				mapOf("assets.list" to buildJsonArray { add(artifact) }, "assets.get" to artifact),
				draftSaveSuccess = false,
			)
		setContent { ClaraTheme { ArtifactsScreen(ClaraRepository(source)) } }

		waitUntil(timeoutMillis = 5_000) { onAllNodesWithText("garden.png").fetchSemanticsNodes().isNotEmpty() }
		onNodeWithText("garden.png").performClick()
		onNodeWithText("Couldn’t open this artifact", substring = true).assertExists()
		onNodeWithContentDescription("Back to artifacts").assertDoesNotExist()

		runOnIdle { source.draftSaveSuccess = true }
		onNodeWithText("garden.png").performClick()
		onNodeWithContentDescription("Back to artifacts").assertExists()
		runOnIdle { source.draftSaveSuccess = false }
		onNodeWithContentDescription("Back to artifacts").performClick()
		onNodeWithText("Couldn’t close this artifact", substring = true).assertExists()
		onNodeWithContentDescription("Back to artifacts").assertExists()
		runOnIdle { assertEquals("asset-1", source.loadDraft("artifact:active-detail")) }
	}
}
