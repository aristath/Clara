package clara.app.ui.components

import androidx.compose.material3.Text
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.MoreVert
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.unit.dp
import androidx.compose.ui.test.assertCountEquals
import androidx.compose.ui.test.assertHeightIsAtLeast
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsFocused
import androidx.compose.ui.test.assertIsNotFocused
import androidx.compose.ui.test.assertIsSelected
import androidx.compose.ui.test.hasClickAction
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithContentDescription
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performTextInput
import clara.app.system.chat.ChatSession
import clara.app.system.service.ConnectionSnapshot
import clara.app.ui.design.ClaraTheme
import clara.app.ui.design.ClaraPalette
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
	fun navigationDrawerIsReachableAndReportsItsDestination() {
		var action: NavigationAction? = null
		var contextMenuOpened = false
		compose.setContent {
			ClaraTheme {
				ClaraShell(
					navigation = NavigationState(),
					connection = ConnectionSnapshot(connected = true, route = "CLOUDFLARE", lastSyncAt = 1),
					statusText = "🌿 Ready to help",
					onNavigate = { action = it },
					headerActions = {
						IconButton(onClick = { contextMenuOpened = true }) {
							Icon(Icons.Outlined.MoreVert, contentDescription = "Chat actions")
						}
					},
				) { Text("Chat body") }
			}
		}

		compose.onNodeWithText("🌿 Ready to help").assertIsDisplayed()
		compose.onNodeWithContentDescription("Connectivity: Clara connected. Clara status: 🌿 Ready to help").assertIsDisplayed()
		compose.onNodeWithContentDescription("Chat screen").assertIsDisplayed()
		compose.onNodeWithContentDescription("Chat actions").performClick()
		compose.runOnIdle { assertEquals(true, contextMenuOpened) }
		compose.onNodeWithContentDescription("Open navigation menu").performClick()
		listOf("Overview", "Files", "Artifacts", "Memory", "Skills").forEach { removed ->
			compose.onAllNodesWithContentDescription("Navigate to $removed").assertCountEquals(0)
		}
		compose.onNodeWithContentDescription("Navigate to Calendar").assertIsDisplayed()
		compose.onNodeWithContentDescription("Navigate to Automations").assertIsDisplayed()
		compose.onNodeWithText("Calendar").performClick()
		compose.runOnIdle {
			assertEquals(NavigationAction.Select(AppDestination.CALENDAR), action)
		}
	}

	@Test
	fun previousChatsExpandAndOpenFromTheChatSubmenu() {
		var selectedSession: String? = null
		compose.setContent {
			ClaraTheme {
				ClaraShell(
					navigation = NavigationState(),
					connection = ConnectionSnapshot(connected = true, route = "CLOUDFLARE"),
					chatSessions =
						listOf(
							ChatSession("session-current", "Garden plans", 2),
							ChatSession("session-archived", "Archived planning", 1, archived = true),
						),
					activeChatSessionId = "session-current",
					onChatSessionSelected = { selectedSession = it },
					onNavigate = {},
				) { Text("Chat body") }
			}
		}

		compose.onNodeWithContentDescription("Open navigation menu").performClick()
		compose.onNodeWithContentDescription("Open chat: Garden plans").assertIsDisplayed().assertIsSelected()
		compose.onNodeWithText("Archived (1)").assertIsDisplayed()
		compose.onAllNodesWithContentDescription("Open archived chat: Archived planning").assertCountEquals(0)
		compose.onNodeWithContentDescription("Expand archived chats").performClick()
		compose.onNodeWithContentDescription("Open archived chat: Archived planning").assertIsDisplayed()
		compose.onNodeWithContentDescription("Collapse previous chats").performClick()
		compose.onAllNodesWithContentDescription("Open chat: Garden plans").assertCountEquals(0)
		compose.onAllNodesWithContentDescription("Open archived chat: Archived planning").assertCountEquals(0)
		compose.onNodeWithContentDescription("Expand previous chats").performClick()
		compose.onNodeWithContentDescription("Open archived chat: Archived planning").performClick()

		compose.runOnIdle { assertEquals("session-archived", selectedSession) }
	}

	@Test
	fun everyScreenKeepsTheNavigationMenuAvailable() {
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

		compose.onNodeWithContentDescription("Open navigation menu").performClick()
		compose.onNodeWithText("Chat").performClick()
		compose.runOnIdle { assertEquals(NavigationAction.Select(AppDestination.CHAT), action) }
	}

	@Test
	fun failedChangeBadgeOpensDiagnostics() {
		var action: NavigationAction? = null
		compose.setContent {
			ClaraTheme {
				ClaraShell(
					navigation = NavigationState(destination = AppDestination.CALENDAR),
					connection = ConnectionSnapshot(connected = true, route = "CLOUDFLARE"),
					syncIssueCount = 2,
					onNavigate = { action = it },
				) { Text("Calendar body") }
			}
		}

		compose.onNodeWithContentDescription("Open navigation menu").performClick()
		compose.onNodeWithContentDescription("Navigate to Diagnostics").performClick()
		compose.runOnIdle { assertEquals(NavigationAction.Select(AppDestination.DIAGNOSTICS), action) }
	}

	@Test
	fun openingTheNavigationDrawerClearsKeyboardFocus() {
		compose.setContent {
			var draft by remember { mutableStateOf("") }
			ClaraTheme {
				ClaraShell(
					navigation = NavigationState(),
					connection = ConnectionSnapshot(),
					onNavigate = {},
				) { OutlinedTextField(draft, { draft = it }, label = { Text("Draft") }) }
			}
		}

		compose.onNodeWithText("Draft").performTextInput("hello")
		compose.onNodeWithText("hello").assertIsFocused()
		compose.onNodeWithContentDescription("Open navigation menu").performClick()
		compose.onNodeWithText("hello").assertIsNotFocused()
	}

	@Test
	fun lightAndDarkThemesUseTheProductBackgrounds() {
		var lightBackground = Color.Unspecified
		var darkBackground = Color.Unspecified
		compose.setContent {
			ClaraTheme(palette = ClaraPalette.LATTE) {
				lightBackground = MaterialTheme.colorScheme.background
				ClaraTheme(palette = ClaraPalette.MOCHA) {
					darkBackground = MaterialTheme.colorScheme.background
					Text("Theme probe")
				}
			}
		}

		compose.onNodeWithText("Theme probe").assertIsDisplayed()
		compose.runOnIdle {
			assertEquals(ClaraPalette.LATTE.colors.base, lightBackground)
			assertEquals(ClaraPalette.MOCHA.colors.base, darkBackground)
		}
	}

	@Test
	fun shellKeepsAccessibleNavigationAtLargeText() {
		compose.setContent {
			val density = LocalDensity.current
			CompositionLocalProvider(LocalDensity provides androidx.compose.ui.unit.Density(density.density, fontScale = 2f)) {
				ClaraTheme(palette = ClaraPalette.MOCHA) {
					ClaraShell(
						navigation = NavigationState(destination = AppDestination.CHAT),
						connection = ConnectionSnapshot(connected = true, route = "CLOUDFLARE", lastSyncAt = 1),
						onNavigate = {},
					) { Text("Large text chat") }
				}
			}
		}

		compose.onNodeWithText("Large text chat").assertIsDisplayed()
		compose.onNodeWithContentDescription("Connectivity: Clara connected. Clara status: Clara").assertIsDisplayed()
		compose.onNodeWithContentDescription("Open navigation menu").performClick()
		compose.onNode(hasText("Chat") and hasClickAction()).assertIsDisplayed().assertIsSelected().assertHeightIsAtLeast(48.dp)
		compose.onNodeWithText("Calendar").assertIsDisplayed().assertHeightIsAtLeast(48.dp)
	}
}
