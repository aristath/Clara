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
import org.junit.Assert.assertFalse
import org.junit.Test

class ProfileRestorationInstrumentedTest {
	@OptIn(ExperimentalTestApi::class)
	@Test
	fun textEditsSurviveRestorationWithoutPersistingPin() = runComposeUiTest {
		val source =
			FakeSystemSource(
				mapOf(
					"profile.get" to buildJsonObject { put("id", "ari"); put("label", "Ari"); put("pinConfigured", true) },
					"identity.get" to buildJsonObject { put("soul", "Clara"); put("user", "Ari") },
					"identity.versions" to buildJsonObject { put("versions", buildJsonArray {}) },
				),
			)
		val repository = ClaraRepository(source)
		val restoration = StateRestorationTester(this)
		restoration.setContent { ClaraTheme { ProfileScreen(repository) } }

		waitUntil(timeoutMillis = 5_000) { onAllNodesWithText("Save account").fetchSemanticsNodes().isNotEmpty() }
		onNodeWithTag("profile-label").performTextReplacement("Ari restored")
		onNodeWithTag("profile-pin").performTextInput("1234")
		onNodeWithTag("profile-soul").performTextReplacement("Clara restored")
		waitUntil(timeoutMillis = 5_000) {
			val stored = source.loadDraft("profile:text").orEmpty()
			stored.contains("Ari restored") && stored.contains("Clara restored")
		}
		assertFalse(source.loadDraft("profile:text").orEmpty().contains("1234"))
		restoration.emulateSaveAndRestore()

		onNodeWithTag("profile-label").assertTextContains("Ari restored")
		onNodeWithTag("profile-soul").assertTextContains("Clara restored")
		onNodeWithText("Save account").performClick()
		assertFalse(source.enqueued.single().second.containsKey("pin"))
	}
}
