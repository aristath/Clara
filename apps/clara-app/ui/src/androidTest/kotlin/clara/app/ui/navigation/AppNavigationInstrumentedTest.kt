package clara.app.ui.navigation

import androidx.compose.material3.Button
import androidx.compose.material3.Text
import androidx.compose.runtime.getValue
import androidx.compose.runtime.setValue
import androidx.compose.ui.test.ExperimentalTestApi
import androidx.compose.ui.test.StateRestorationTester
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.runComposeUiTest
import org.junit.Test

class AppNavigationInstrumentedTest {
	@OptIn(ExperimentalTestApi::class)
	@Test
	fun selectedDestinationSurvivesStateRestoration() = runComposeUiTest {
		val restoration = StateRestorationTester(this)
		restoration.setContent {
			var navigation by rememberNavigationState()
			Button(
				onClick = {
					navigation = NavigationReducer.reduce(navigation, NavigationAction.Select(AppDestination.FILES))
				},
			) { Text(navigation.destination.name) }
		}

		onNodeWithText("CHAT").performClick()
		onNodeWithText("FILES").assertIsDisplayed()
		restoration.emulateSaveAndRestore()
		onNodeWithText("FILES").assertIsDisplayed()
	}
}
