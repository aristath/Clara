package clara.app.ui.components

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.AccountCircle
import androidx.compose.material.icons.outlined.Build
import androidx.compose.material.icons.outlined.CalendarMonth
import androidx.compose.material.icons.outlined.CheckCircleOutline
import androidx.compose.material.icons.outlined.ChatBubbleOutline
import androidx.compose.material.icons.outlined.Dashboard
import androidx.compose.material.icons.outlined.Description
import androidx.compose.material.icons.outlined.Devices
import androidx.compose.material.icons.outlined.Extension
import androidx.compose.material.icons.outlined.Image
import androidx.compose.material.icons.outlined.Memory
import androidx.compose.material.icons.outlined.Menu
import androidx.compose.material.icons.outlined.Settings
import androidx.compose.material.icons.outlined.SyncProblem
import androidx.compose.material3.Badge
import androidx.compose.material3.BadgedBox
import androidx.compose.material3.CenterAlignedTopAppBar
import androidx.compose.material3.DrawerValue
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalDrawerSheet
import androidx.compose.material3.ModalNavigationDrawer
import androidx.compose.material3.NavigationDrawerItem
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.rememberDrawerState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.platform.LocalSoftwareKeyboardController
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import clara.app.system.service.ConnectionSnapshot
import clara.app.ui.design.Amber
import clara.app.ui.design.Coral
import clara.app.ui.design.Moss
import clara.app.ui.navigation.AppDestination
import clara.app.ui.navigation.NavigationAction
import clara.app.ui.navigation.NavigationState
import kotlinx.coroutines.launch

data class RoutePresentation(
	val label: String,
	val colour: Color,
)

fun routePresentation(connection: ConnectionSnapshot): RoutePresentation =
	when {
		connection.connected -> RoutePresentation("Tor connected", Moss)
		connection.message?.contains("Tor", ignoreCase = true) == true -> RoutePresentation("Starting private route", Amber)
		connection.message?.contains("connect", ignoreCase = true) == true -> RoutePresentation("Connecting through Tor", Amber)
		else -> RoutePresentation("Offline", Coral)
	}

private data class DrawerDestination(
	val destination: AppDestination,
	val icon: ImageVector,
)

private val drawerDestinations =
	listOf(
		DrawerDestination(AppDestination.CHAT, Icons.Outlined.ChatBubbleOutline),
		DrawerDestination(AppDestination.CALENDAR, Icons.Outlined.CalendarMonth),
		DrawerDestination(AppDestination.TODOS, Icons.Outlined.CheckCircleOutline),
		DrawerDestination(AppDestination.OVERVIEW, Icons.Outlined.Dashboard),
		DrawerDestination(AppDestination.PROFILE, Icons.Outlined.AccountCircle),
		DrawerDestination(AppDestination.FILES, Icons.Outlined.Description),
		DrawerDestination(AppDestination.ARTIFACTS, Icons.Outlined.Image),
		DrawerDestination(AppDestination.MEMORY, Icons.Outlined.Memory),
		DrawerDestination(AppDestination.SKILLS, Icons.Outlined.Extension),
		DrawerDestination(AppDestination.SETTINGS, Icons.Outlined.Settings),
		DrawerDestination(AppDestination.CONNECT, Icons.Outlined.Devices),
		DrawerDestination(AppDestination.DIAGNOSTICS, Icons.Outlined.Build),
	)

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun ClaraShell(
	navigation: NavigationState,
	connection: ConnectionSnapshot,
	syncIssueCount: Int = 0,
	onNavigate: (NavigationAction) -> Unit,
	content: @Composable () -> Unit,
) {
	val drawerState = rememberDrawerState(DrawerValue.Closed)
	val scope = rememberCoroutineScope()
	val focusManager = LocalFocusManager.current
	val keyboard = LocalSoftwareKeyboardController.current
	val dismissInput = {
		focusManager.clearFocus(force = true)
		keyboard?.hide()
	}
	ModalNavigationDrawer(
		drawerState = drawerState,
		drawerContent = {
			ModalDrawerSheet {
				Column(
					modifier = Modifier.fillMaxWidth().padding(horizontal = 20.dp, vertical = 18.dp),
					verticalArrangement = Arrangement.spacedBy(5.dp),
				) {
					Text("CLARA", style = MaterialTheme.typography.titleMedium)
					ConnectionLabel(connection, accessible = false)
				}
				HorizontalDivider()
				LazyColumn(
					modifier = Modifier.fillMaxSize().padding(horizontal = 12.dp, vertical = 8.dp).testTag("navigation-drawer"),
					verticalArrangement = Arrangement.spacedBy(2.dp),
				) {
					items(drawerDestinations, key = { it.destination.name }) { item ->
						NavigationDrawerItem(
							modifier = Modifier.semantics { contentDescription = "Navigate to ${item.destination.label}" },
							label = { Text(item.destination.label) },
							selected = navigation.destination == item.destination,
							onClick = {
								dismissInput()
								scope.launch {
									drawerState.close()
									onNavigate(NavigationAction.Select(item.destination))
								}
							},
							icon = { Icon(item.icon, contentDescription = null) },
						)
					}
				}
			}
		},
	) {
		Scaffold(
			topBar = {
				CenterAlignedTopAppBar(
					title = {
						Column(horizontalAlignment = Alignment.CenterHorizontally) {
							Text(
								navigation.destination.label,
								modifier = Modifier.semantics { contentDescription = "${navigation.destination.label} screen" },
								maxLines = 1,
								overflow = TextOverflow.Ellipsis,
							)
							ConnectionLabel(connection)
						}
					},
					navigationIcon = {
						IconButton(onClick = { dismissInput(); scope.launch { drawerState.open() } }) {
							Icon(Icons.Outlined.Menu, contentDescription = "Open navigation menu")
						}
					},
					actions = {
						if (syncIssueCount > 0 && navigation.destination != AppDestination.DIAGNOSTICS) {
							IconButton(onClick = { dismissInput(); onNavigate(NavigationAction.Select(AppDestination.DIAGNOSTICS)) }) {
								BadgedBox(
									badge = {
										Badge(containerColor = MaterialTheme.colorScheme.error) {
											Text(if (syncIssueCount > 99) "99+" else syncIssueCount.toString())
										}
									},
								) {
									Icon(
										Icons.Outlined.SyncProblem,
										contentDescription = syncIssueDescription(syncIssueCount),
										tint = MaterialTheme.colorScheme.error,
									)
								}
							}
						}
					},
				)
			},
		) { padding ->
			Box(Modifier.fillMaxSize().padding(padding)) { content() }
		}
	}
}

internal fun syncIssueDescription(count: Int): String =
	if (count == 1) "1 change needs attention. Open Diagnostics" else "$count changes need attention. Open Diagnostics"

@Composable
private fun ConnectionLabel(
	connection: ConnectionSnapshot,
	accessible: Boolean = true,
) {
	val route = routePresentation(connection)
	val modifier = if (accessible) Modifier.semantics { contentDescription = "Connection: ${route.label}" } else Modifier
	Row(
		horizontalArrangement = Arrangement.spacedBy(5.dp),
		verticalAlignment = Alignment.CenterVertically,
		modifier = modifier,
	) {
		Box(Modifier.size(6.dp).background(route.colour))
		Text(route.label, style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
	}
}

@Composable
fun QuietCard(
	onClick: (() -> Unit)? = null,
	content: @Composable () -> Unit,
) {
	Surface(
		shape = MaterialTheme.shapes.medium,
		tonalElevation = 0.dp,
		border = BorderStroke(1.dp, MaterialTheme.colorScheme.outline.copy(alpha = 0.38f)),
		modifier = Modifier.fillMaxWidth().then(if (onClick != null) Modifier.clickable(onClick = onClick) else Modifier),
	) {
		Box(Modifier.padding(16.dp)) { content() }
	}
}
