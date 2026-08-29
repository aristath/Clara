package clara.app.ui.screens

import androidx.compose.ui.test.ExperimentalTestApi
import androidx.compose.ui.test.StateRestorationTester
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performTextReplacement
import androidx.compose.ui.test.runComposeUiTest
import clara.app.system.data.ClaraRepository
import clara.app.ui.design.ClaraTheme
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertTrue
import org.junit.Assert.assertNull
import org.junit.Test

class PhoneFolderRestorationInstrumentedTest {
	@OptIn(ExperimentalTestApi::class)
	@Test
	fun latestEncryptedTextAndExternalConflictSurviveRepeatedRestoration() = runComposeUiTest {
		val repository = ClaraRepository(FakeSystemSource(emptyMap()))
		val actions = FakePhoneFolderActions().apply { text = "changed elsewhere" }
		val uri = "content://phone/root/notes.txt"
		runBlocking { repository.saveSensitiveDraft(
			PHONE_TEXT_ACTIVE_DETAIL,
			"""{"folderId":"folder","uri":"$uri"}""",
		) }
		runBlocking { repository.saveSensitiveDraft(phoneTextDraftKey(uri), """{"original":"before","text":"my draft"}""") }
		val restoration = StateRestorationTester(this)
		restoration.setContent { ClaraTheme { PhoneFoldersPane(repository, "", actions) } }

		waitUntil(timeoutMillis = 5_000) { onAllNodesWithText("Use saved draft").fetchSemanticsNodes().isNotEmpty() }
		onNodeWithText("Save to phone").assertIsNotEnabled()
		runOnIdle {
			assertTrue(runBlocking { repository.loadSensitiveDraft(phoneTextDraftKey(uri)) }.orEmpty().contains("\"conflict\":true"))
		}
		restoration.emulateSaveAndRestore()

		waitUntil(timeoutMillis = 5_000) { onAllNodesWithText("Use saved draft").fetchSemanticsNodes().isNotEmpty() }
		onNodeWithText("Save to phone").assertIsNotEnabled()
		onNodeWithText("my draft").performTextReplacement("latest draft")
		runOnIdle {
			val stored = runBlocking { repository.loadSensitiveDraft(phoneTextDraftKey(uri)) }.orEmpty()
			assertTrue(stored.contains("latest draft"))
			assertTrue(stored.contains("\"conflict\":true"))
		}
		restoration.emulateSaveAndRestore()

		waitUntil(timeoutMillis = 5_000) { onAllNodesWithText("latest draft").fetchSemanticsNodes().isNotEmpty() }
		onNodeWithText("Use saved draft").assertExists()
		onNodeWithText("Save to phone").assertIsNotEnabled()
	}

	@OptIn(ExperimentalTestApi::class)
	@Test
	fun completedPhoneWriteIsReconciledWhenProcessDiedBeforeDraftCleanup() = runComposeUiTest {
		val source = FakeSystemSource(emptyMap())
		val repository = ClaraRepository(source)
		val actions = FakePhoneFolderActions().apply { text = "committed text" }
		val uri = "content://phone/root/notes.txt"
		runBlocking { repository.saveSensitiveDraft(
			PHONE_TEXT_ACTIVE_DETAIL,
			"""{"folderId":"folder","uri":"$uri"}""",
		) }
		runBlocking { repository.saveSensitiveDraft(phoneTextDraftKey(uri), """{"original":"before","text":"committed text"}""") }
		setContent { ClaraTheme { PhoneFoldersPane(repository, "", actions) } }

		waitUntil(timeoutMillis = 5_000) { onAllNodesWithText("committed text").fetchSemanticsNodes().isNotEmpty() }
		onNodeWithText("Save to phone").assertIsNotEnabled()
		runOnIdle { assertNull(runBlocking { repository.loadSensitiveDraft(phoneTextDraftKey(uri)) }) }
	}
}
