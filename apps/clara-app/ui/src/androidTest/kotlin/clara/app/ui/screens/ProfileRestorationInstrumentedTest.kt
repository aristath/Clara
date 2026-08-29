package clara.app.ui.screens

import androidx.compose.ui.test.ExperimentalTestApi
import androidx.compose.ui.test.StateRestorationTester
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertTextContains
import androidx.compose.ui.test.hasScrollAction
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.test.performTextInput
import androidx.compose.ui.test.performTextReplacement
import androidx.compose.ui.test.performTouchInput
import androidx.compose.ui.test.runComposeUiTest
import androidx.compose.ui.test.swipeUp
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
	fun identityRestoreReportsQueueFailureAndRemainsRetryable() = runComposeUiTest {
		val source =
			FakeSystemSource(
				mapOf(
					"profile.get" to buildJsonObject { put("id", "user-1"); put("label", "User-1"); put("pinConfigured", true) },
					"identity.get" to buildJsonObject { put("soul", "Clara"); put("user", "User-1") },
					"identity.versions" to
						buildJsonObject {
							put(
								"versions",
								buildJsonArray {
									add(buildJsonObject { put("version", 3); put("content", "Earlier identity"); put("updatedAt", 1) })
								},
							)
						},
				),
				enqueueSuccess = false,
			)
		val repository = ClaraRepository(source)
		setContent { ClaraTheme { ProfileScreen(repository) } }

		waitUntil(timeoutMillis = 5_000) { onAllNodesWithText("Save identity").fetchSemanticsNodes().isNotEmpty() }
		onNode(hasScrollAction()).performTouchInput { swipeUp() }
		waitUntil(timeoutMillis = 5_000) { onAllNodesWithText("Version history").fetchSemanticsNodes().isNotEmpty() }
		onNodeWithText("Version history").performScrollTo()
		onNode(hasScrollAction()).performTouchInput { swipeUp() }
		onNodeWithText("Restore").performClick()
		onNodeWithText("Could not queue version 3 for restore").performScrollTo().assertIsDisplayed()
		onNodeWithTag("profile-soul").performScrollTo().assertTextContains("Clara")
		runOnIdle { source.enqueueSuccess = true }

		onNodeWithText("Restore").performScrollTo().performClick()
		onNodeWithText("Version 3 queued for restore").performScrollTo().assertIsDisplayed()
		onNodeWithTag("profile-soul").performScrollTo().assertTextContains("Earlier identity")
		runOnIdle { assertEquals("identity.restore", source.enqueued.single().first) }
	}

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
			val stored = source.loadSensitiveDraft("profile:text").orEmpty()
			stored.contains("User-1 restored") && stored.contains("Clara restored") &&
				source.loadSensitiveDraft("profile:pin").orEmpty().contains("1234")
		}
		assertFalse(source.loadSensitiveDraft("profile:text").orEmpty().contains("1234"))
		restoration.emulateSaveAndRestore()

		onNodeWithTag("profile-label").assertTextContains("User-1 restored")
		onNodeWithTag("profile-soul").assertTextContains("Clara restored")
		onNodeWithText("Save account").performClick()
		assertFalse(source.loadSensitiveDraft("profile:text").orEmpty().contains("1234"))
		assertEquals("1234", source.enqueued.single().second["pin"]?.toString()?.trim('"'))
		runOnIdle {
			assertEquals(null, source.loadSensitiveDraft("profile:pin"))
			val remaining = source.loadSensitiveDraft("profile:text").orEmpty()
			assertFalse(remaining.contains("User-1 restored"))
			assertEquals(true, remaining.contains("Clara restored"))
		}
	}

	@OptIn(ExperimentalTestApi::class)
	@Test
	fun profileKeepsCurrentInputVisibleAndRetainsDurableIdentityWhenQueueingFails() = runComposeUiTest {
		val source =
			FakeSystemSource(
				mapOf(
					"profile.get" to buildJsonObject { put("id", "user-1"); put("label", "User-1"); put("pinConfigured", true) },
					"identity.get" to buildJsonObject { put("soul", "Clara"); put("user", "User-1") },
					"identity.versions" to buildJsonObject { put("versions", buildJsonArray {}) },
				),
			)
		val repository = ClaraRepository(source)
		setContent { ClaraTheme { ProfileScreen(repository) } }

		waitUntil(timeoutMillis = 5_000) { onAllNodesWithText("Save account").fetchSemanticsNodes().isNotEmpty() }
		runOnIdle { source.sensitiveDraftSaveSuccess = false }
		onNodeWithTag("profile-label").performTextReplacement("Current unsaved label")
		onNodeWithText("Couldn’t save this draft securely on the phone", substring = true).assertIsDisplayed()
		onNodeWithTag("profile-label").assertTextContains("Current unsaved label")
		runOnIdle { assertEquals(null, source.loadSensitiveDraft("profile:text")) }

		runOnIdle { source.sensitiveDraftSaveSuccess = true }
		onNodeWithTag("profile-soul").performTextReplacement("Durable identity")
		waitUntil(timeoutMillis = 5_000) { source.loadSensitiveDraft("profile:text").orEmpty().contains("Durable identity") }
		runOnIdle { source.enqueueSuccess = false }
		onNodeWithText("Save identity").performScrollTo().performClick()
		onNodeWithText("Could not queue the identity update").performScrollTo().assertIsDisplayed()
		runOnIdle {
			assertEquals(true, source.loadSensitiveDraft("profile:text").orEmpty().contains("Durable identity"))
			assertEquals(true, source.enqueued.isEmpty())
		}
	}
}
