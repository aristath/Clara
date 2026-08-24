package clara.app.ui.components

import androidx.compose.material3.Text
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import clara.app.system.service.ConnectionSnapshot
import clara.app.ui.design.ClaraTheme
import clara.app.ui.navigation.AppDestination
import clara.app.ui.navigation.NavigationAction
import clara.app.ui.navigation.NavigationState
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test

class ClaraShellInstrumentedTest {
	@get:Rule
	val compose = createComposeRule()

	@Test
	fun primaryNavigationIsReachableAndReportsItsDestination() {
		var action: NavigationAction? = null
		compose.setContent {
			ClaraTheme {
				ClaraShell(
					navigation = NavigationState(),
					connection = ConnectionSnapshot(connected = true, route = "LAN_V4"),
					onNavigate = { action = it },
				) { Text("Chat body") }
			}
		}

		compose.onNodeWithContentDescription("Connection: On this network").assertIsDisplayed()
		compose.onNodeWithText("Calendar").performClick()
		compose.runOnIdle {
			assertEquals(NavigationAction.Select(AppDestination.CALENDAR), action)
		}
	}

	@Test
	fun detailDestinationHasAnAccessibleBackAction() {
		var action: NavigationAction? = null
		compose.setContent {
			ClaraTheme {
				ClaraShell(
					navigation = NavigationState(destination = AppDestination.FILES),
					connection = ConnectionSnapshot(),
					onNavigate = { action = it },
				) { Text("Files body") }
			}
		}

		compose.onNodeWithContentDescription("Back to More").performClick()
		compose.runOnIdle { assertEquals(NavigationAction.Back, action) }
	}

	@Test
	fun failedChangeBadgeOpensDiagnostics() {
		var action: NavigationAction? = null
		compose.setContent {
			ClaraTheme {
				ClaraShell(
					navigation = NavigationState(destination = AppDestination.CALENDAR),
					connection = ConnectionSnapshot(connected = true, route = "TOR"),
					syncIssueCount = 2,
					onNavigate = { action = it },
				) { Text("Calendar body") }
			}
		}

		compose.onNodeWithText("2").assertIsDisplayed()
		compose.onNodeWithContentDescription("2 changes need attention. Open Diagnostics").performClick()
		compose.runOnIdle { assertEquals(NavigationAction.Select(AppDestination.DIAGNOSTICS), action) }
	}
}
