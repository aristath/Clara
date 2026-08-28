package clara.app.ui.screens

import androidx.compose.ui.test.ExperimentalTestApi
import androidx.compose.ui.test.StateRestorationTester
import androidx.compose.ui.test.assertCountEquals
import androidx.compose.ui.test.assertTextContains
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performTextReplacement
import androidx.compose.ui.test.runComposeUiTest
import clara.app.system.data.ClaraRepository
import clara.app.ui.design.ClaraTheme
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class MeetingConsentRestorationInstrumentedTest {
	@OptIn(ExperimentalTestApi::class)
	@Test
	fun consentTitlePersistsImmediatelyAndRestoresUntilExplicitDismissal() = runComposeUiTest {
		val repository = ClaraRepository(FakePrimarySource())
		val restoration = StateRestorationTester(this)
		restoration.setContent { ClaraTheme { ChatSurface(repository, FakeChatController()) } }

		onNodeWithContentDescription("Attach files").performClick()
		onNodeWithText("Record meeting").performClick()
		onNodeWithTag("meeting-consent-title").performTextReplacement("Lifecycle review")
		runOnIdle {
			assertEquals("Lifecycle review", repository.loadSensitiveDraft(MEETING_CONSENT_TITLE_DRAFT_KEY))
		}
		restoration.emulateSaveAndRestore()

		onNodeWithText("Record meeting").assertExists()
		onNodeWithTag("meeting-consent-title").assertTextContains("Lifecycle review")
		onNodeWithText("Cancel").performClick()
		runOnIdle { assertNull(repository.loadSensitiveDraft(MEETING_CONSENT_TITLE_DRAFT_KEY)) }
		restoration.emulateSaveAndRestore()

		onAllNodesWithTag("meeting-consent-title").assertCountEquals(0)
	}

	@OptIn(ExperimentalTestApi::class)
	@Test
	fun consentNeverOpensChangesOrClosesPastRejectedSecureWrites() = runComposeUiTest {
		val source = FakePrimarySource(sensitiveDraftSaveSuccess = false)
		val repository = ClaraRepository(source)
		setContent { ClaraTheme { ChatSurface(repository, FakeChatController()) } }

		onNodeWithContentDescription("Attach files").performClick()
		onNodeWithText("Record meeting").performClick()
		onAllNodesWithTag("meeting-consent-title").assertCountEquals(0)
		onNodeWithText("Couldn’t open the meeting recording request", substring = true).assertExists()
		onNodeWithText("Close").performClick()

		runOnIdle { source.sensitiveDraftSaveSuccess = true }
		onNodeWithContentDescription("Attach files").performClick()
		onNodeWithText("Record meeting").performClick()
		val original = repository.loadSensitiveDraft(MEETING_CONSENT_TITLE_DRAFT_KEY)
		runOnIdle { source.sensitiveDraftSaveSuccess = false }
		onNodeWithTag("meeting-consent-title").performTextReplacement("Must not appear")
		onNodeWithText("Couldn’t save the meeting title", substring = true).assertExists()
		runOnIdle { assertEquals(original, repository.loadSensitiveDraft(MEETING_CONSENT_TITLE_DRAFT_KEY)) }
		onNodeWithText("Close").performClick()
		onNodeWithTag("meeting-consent-title").assertTextContains(original.orEmpty())

		onNodeWithText("Cancel").performClick()
		onNodeWithText("Couldn’t dismiss the meeting recording request", substring = true).assertExists()
		onNodeWithText("Close").performClick()
		onNodeWithTag("meeting-consent-title").assertExists()
		runOnIdle { assertEquals(original, repository.loadSensitiveDraft(MEETING_CONSENT_TITLE_DRAFT_KEY)) }
	}
}
