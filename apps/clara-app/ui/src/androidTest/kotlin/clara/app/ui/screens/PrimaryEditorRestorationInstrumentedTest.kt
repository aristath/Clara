package clara.app.ui.screens

import androidx.compose.ui.test.ExperimentalTestApi
import androidx.compose.ui.test.StateRestorationTester
import androidx.compose.ui.test.hasSetTextAction
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performTextInput
import androidx.compose.ui.test.runComposeUiTest
import clara.app.system.data.ClaraRepository
import clara.app.ui.design.ClaraTheme
import org.junit.Assert.assertTrue
import org.junit.Test

class PrimaryEditorRestorationInstrumentedTest {
	@OptIn(ExperimentalTestApi::class)
	@Test
	fun todoEditorAndDraftSurviveSavedStateRestoration() = runComposeUiTest {
		val source = FakePrimarySource()
		val repository = ClaraRepository(source)
		val restoration = StateRestorationTester(this)
		restoration.setContent { ClaraTheme { TodosScreen(repository) } }

		onNodeWithContentDescription("Add todo").performClick()
		onNodeWithText("Title").performTextInput("Restored todo")
		waitUntil(timeoutMillis = 5_000) { source.drafts["todo:new"]?.contains("Restored todo") == true }
		restoration.emulateSaveAndRestore()
		mainClock.advanceTimeBy(1_000)

		onNodeWithText("New todo").assertExists()
		onNode(hasText("Restored todo") and hasSetTextAction()).assertExists()
		assertTrue(source.drafts.containsKey("todo:new"))
	}

	@OptIn(ExperimentalTestApi::class)
	@Test
	fun calendarEditorAndDraftSurviveSavedStateRestoration() = runComposeUiTest {
		val source = FakePrimarySource()
		val repository = ClaraRepository(source)
		val restoration = StateRestorationTester(this)
		restoration.setContent { ClaraTheme { CalendarScreen(repository) } }

		onNodeWithContentDescription("Add event").performClick()
		onNodeWithText("Title").performTextInput("Restored event")
		waitUntil(timeoutMillis = 5_000) { source.drafts["event:new"]?.contains("Restored event") == true }
		restoration.emulateSaveAndRestore()
		mainClock.advanceTimeBy(1_000)

		onNodeWithText("New event").assertExists()
		onNode(hasText("Restored event") and hasSetTextAction()).assertExists()
		assertTrue(source.drafts.containsKey("event:new"))
	}
}
