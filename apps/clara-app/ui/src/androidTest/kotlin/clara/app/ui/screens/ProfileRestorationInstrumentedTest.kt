package clara.app.ui.screens

import androidx.compose.ui.test.ExperimentalTestApi
import androidx.compose.ui.test.StateRestorationTester
import androidx.compose.ui.test.assertTextContains
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performTextInput
import androidx.compose.ui.test.performTextReplacement
import androidx.compose.ui.test.runComposeUiTest
import clara.app.system.data.ClaraRepository
import clara.app.ui.design.ClaraTheme
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Test

class ProfileRestorationInstrumentedTest {
	@OptIn(ExperimentalTestApi::class)
	@Test
	fun textAndEncryptedPinEditsSurviveRestorationAndClearAfterSave() = runComposeUiTest {
		val source =
			FakeSystemSource(
				mapOf(
					"profile.get" to buildJsonObject { put("id", "user-1"); put("label", "User-1"); put("pinConfigured", true) },
					"identity.get" to buildJsonObject { put("soul", "Clara"); put("user", "User-1") },
					"identity.versions" to buildJsonObject { put("versions", buildJsonArray {}) },
				),
			)
		val repository = ClaraRepository(source)
		val restoration = StateRestorationTester(this)
		restoration.setContent { ClaraTheme { ProfileScreen(repository) } }

		waitUntil(timeoutMillis = 5_000) { onAllNodesWithText("Save account").fetchSemanticsNodes().isNotEmpty() }
		onNodeWithTag("profile-label").performTextReplacement("User-1 restored")
		onNodeWithTag("profile-pin").performTextInput("1234")
		onNodeWithTag("profile-pin-confirmation").performTextInput("1234")
		onNodeWithTag("profile-soul").performTextReplacement("Clara restored")
		waitUntil(timeoutMillis = 5_000) {
			val stored = source.loadDraft("profile:text").orEmpty()
			stored.contains("User-1 restored") && stored.contains("Clara restored")
		}
		assertFalse(source.loadDraft("profile:text").orEmpty().contains("1234"))
		waitUntil(timeoutMillis = 5_000) { source.loadSensitiveDraft("profile:pin").orEmpty().contains("1234") }
		restoration.emulateSaveAndRestore()

		onNodeWithTag("profile-label").assertTextContains("User-1 restored")
		onNodeWithTag("profile-soul").assertTextContains("Clara restored")
		onNodeWithText("Save account").performClick()
		assertFalse(source.loadDraft("profile:text").orEmpty().contains("1234"))
		assertEquals("1234", source.enqueued.single().second["pin"]?.toString()?.trim('"'))
		waitUntil(timeoutMillis = 5_000) { source.loadSensitiveDraft("profile:pin") == null }
	}
}
