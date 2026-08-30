package clara.app.ui.components

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.AccountCircle
import androidx.compose.material.icons.outlined.Archive
import androidx.compose.material.icons.outlined.AutoAwesome
import androidx.compose.material.icons.outlined.Build
import androidx.compose.material.icons.outlined.CalendarMonth
import androidx.compose.material.icons.outlined.CheckCircleOutline
import androidx.compose.material.icons.outlined.ChatBubbleOutline
import androidx.compose.material.icons.outlined.Devices
import androidx.compose.material.icons.outlined.ExpandLess
import androidx.compose.material.icons.outlined.ExpandMore
import androidx.compose.material.icons.outlined.Menu
import androidx.compose.material.icons.outlined.Settings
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
import androidx.compose.material3.NavigationDrawerItemDefaults
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.rememberDrawerState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.RectangleShape
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.platform.LocalSoftwareKeyboardController
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import clara.app.system.chat.ChatSession
import clara.app.system.service.ConnectionSnapshot
import clara.app.ui.design.LocalCatppuccinColors
import clara.app.ui.navigation.AppDestination
import clara.app.ui.navigation.NavigationAction
import clara.app.ui.navigation.NavigationState
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive

data class RoutePresentation(
	val label: String,
	val tone: RouteTone,
)

enum class RouteTone { CONNECTED, CONNECTING, OFFLINE }

fun routePresentation(connection: ConnectionSnapshot): RoutePresentation =
	when {
		connection.connected && connection.lastSyncAt <= 0 -> RoutePresentation("Syncing with Clara", RouteTone.CONNECTING)
		connection.connected -> RoutePresentation("Tor connected", RouteTone.CONNECTED)
		connection.message?.contains("Tor", ignoreCase = true) == true -> RoutePresentation("Starting private route", RouteTone.CONNECTING)
		connection.message?.contains("connect", ignoreCase = true) == true -> RoutePresentation("Connecting through Tor", RouteTone.CONNECTING)
		else -> RoutePresentation("Offline", RouteTone.OFFLINE)
	}

@Composable
internal fun RoutePresentation.colour(): Color {
	val colors = LocalCatppuccinColors.current
	return when (tone) {
		RouteTone.CONNECTED -> colors.green
		RouteTone.CONNECTING -> colors.yellow
		RouteTone.OFFLINE -> colors.red
	}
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
		DrawerDestination(AppDestination.AUTOMATIONS, Icons.Outlined.AutoAwesome),
		DrawerDestination(AppDestination.PROFILE, Icons.Outlined.AccountCircle),
		DrawerDestination(AppDestination.SETTINGS, Icons.Outlined.Settings),
		DrawerDestination(AppDestination.CONNECT, Icons.Outlined.Devices),
		DrawerDestination(AppDestination.DIAGNOSTICS, Icons.Outlined.Build),
	)

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun ClaraShell(
	navigation: NavigationState,
	connection: ConnectionSnapshot,
	statusText: String = "Clara",
	syncIssueCount: Int = 0,
	chatSessions: List<ChatSession> = emptyList(),
	activeChatSessionId: String? = null,
	onChatSessionSelected: (String) -> Unit = {},
	onNavigate: (NavigationAction) -> Unit,
	headerActions: @Composable RowScope.() -> Unit = {},
	content: @Composable () -> Unit,
) {
	val drawerState = rememberDrawerState(DrawerValue.Closed)
	val scope = rememberCoroutineScope()
	var chatsExpanded by rememberSaveable { mutableStateOf(true) }
	var archivedChatsExpanded by rememberSaveable { mutableStateOf(false) }
	val currentChatSessions = chatSessions.filterNot(ChatSession::archived)
	val archivedChatSessions = chatSessions.filter(ChatSession::archived)
	val focusManager = LocalFocusManager.current
	val keyboard = LocalSoftwareKeyboardController.current
	val drawerItemColors =
		NavigationDrawerItemDefaults.colors(
			selectedContainerColor = Color.Transparent,
			unselectedContainerColor = Color.Transparent,
			selectedIconColor = MaterialTheme.colorScheme.primary,
			selectedTextColor = MaterialTheme.colorScheme.primary,
		)
	val dismissInput = {
		focusManager.clearFocus(force = true)
		keyboard?.hide()
	}
	ModalNavigationDrawer(
		drawerState = drawerState,
		drawerContent = {
			ModalDrawerSheet {
				Row(
					modifier = Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 12.dp),
					horizontalArrangement = Arrangement.spacedBy(10.dp),
					verticalAlignment = Alignment.CenterVertically,
				) {
					Text("CLARA", style = MaterialTheme.typography.labelLarge)
					ConnectionLabel(connection, accessible = false)
				}
				HorizontalDivider()
				LazyColumn(
					modifier = Modifier.fillMaxSize().padding(horizontal = 8.dp, vertical = 4.dp).testTag("navigation-drawer"),
				) {
					drawerDestinations.forEach { drawerItem ->
						item(key = drawerItem.destination.name) {
							NavigationDrawerItem(
								modifier = Modifier.height(48.dp).semantics { contentDescription = "Navigate to ${drawerItem.destination.label}" },
								shape = RectangleShape,
								colors = drawerItemColors,
								label = { Text(drawerItem.destination.label) },
								selected =
									navigation.destination == drawerItem.destination &&
										(drawerItem.destination != AppDestination.CHAT || chatSessions.none { it.id == activeChatSessionId }),
								onClick = {
									dismissInput()
									scope.launch {
										drawerState.close()
										onNavigate(NavigationAction.Select(drawerItem.destination))
									}
								},
								icon = {
									if (drawerItem.destination == AppDestination.DIAGNOSTICS && syncIssueCount > 0) {
										BadgedBox(badge = { Badge(containerColor = MaterialTheme.colorScheme.error) { Text(issueCountLabel(syncIssueCount)) } }) {
											Icon(drawerItem.icon, contentDescription = null)
										}
									} else {
										Icon(drawerItem.icon, contentDescription = null)
									}
								},
								badge =
									if (drawerItem.destination == AppDestination.CHAT && chatSessions.isNotEmpty()) {
										{
											IconButton(
												onClick = { chatsExpanded = !chatsExpanded },
												modifier = Modifier.size(36.dp),
											) {
												Icon(
													if (chatsExpanded) Icons.Outlined.ExpandLess else Icons.Outlined.ExpandMore,
													contentDescription = if (chatsExpanded) "Collapse previous chats" else "Expand previous chats",
												)
											}
										}
									} else {
										null
									},
							)
						}
						if (drawerItem.destination == AppDestination.CHAT && chatsExpanded) {
							items(currentChatSessions, key = { "chat-${it.id}" }) { session ->
								NavigationDrawerItem(
									modifier =
										Modifier
											.padding(start = 24.dp)
											.height(44.dp)
											.semantics { contentDescription = "Open chat: ${session.name}" },
									shape = RectangleShape,
									colors = drawerItemColors,
									label = { Text(session.name, maxLines = 1, overflow = TextOverflow.Ellipsis) },
									selected = navigation.destination == AppDestination.CHAT && activeChatSessionId == session.id,
									onClick = {
										dismissInput()
										scope.launch {
											drawerState.close()
											onChatSessionSelected(session.id)
										}
									},
									icon = { Icon(Icons.Outlined.ChatBubbleOutline, contentDescription = null) },
								)
							}
							if (archivedChatSessions.isNotEmpty()) {
								item(key = "archived-chats") {
									NavigationDrawerItem(
										modifier =
											Modifier
												.padding(start = 24.dp)
												.height(44.dp)
												.semantics {
													contentDescription =
														if (archivedChatsExpanded) "Collapse archived chats" else "Expand archived chats"
												},
										label = { Text("Archived (${archivedChatSessions.size})") },
										shape = RectangleShape,
										colors = drawerItemColors,
										selected =
											navigation.destination == AppDestination.CHAT &&
												archivedChatSessions.any { it.id == activeChatSessionId },
										onClick = { archivedChatsExpanded = !archivedChatsExpanded },
										icon = { Icon(Icons.Outlined.Archive, contentDescription = null) },
										badge = {
											Icon(
												if (archivedChatsExpanded) Icons.Outlined.ExpandLess else Icons.Outlined.ExpandMore,
												contentDescription = null,
											)
										},
									)
								}
							}
							if (archivedChatsExpanded) {
								items(archivedChatSessions, key = { "archived-chat-${it.id}" }) { session ->
								NavigationDrawerItem(
									modifier =
										Modifier
											.padding(start = 48.dp)
											.height(44.dp)
											.semantics { contentDescription = "Open archived chat: ${session.name}" },
									shape = RectangleShape,
									colors = drawerItemColors,
										label = { Text(session.name, maxLines = 1, overflow = TextOverflow.Ellipsis) },
										selected = navigation.destination == AppDestination.CHAT && activeChatSessionId == session.id,
										onClick = {
											dismissInput()
											scope.launch {
												drawerState.close()
												onChatSessionSelected(session.id)
											}
										},
										icon = { Icon(Icons.Outlined.ChatBubbleOutline, contentDescription = null) },
									)
								}
							}
						}
					}
				}
			}
		},
	) {
		Scaffold(
			topBar = {
				CenterAlignedTopAppBar(
					title = { ClaraPresence(statusText, connection) },
					navigationIcon = {
						IconButton(onClick = { dismissInput(); scope.launch { drawerState.open() } }) {
							if (syncIssueCount > 0) {
								BadgedBox(badge = { Badge(containerColor = MaterialTheme.colorScheme.error) { Text(issueCountLabel(syncIssueCount)) } }) {
									Icon(Icons.Outlined.Menu, contentDescription = "Open navigation menu")
								}
							} else {
								Icon(Icons.Outlined.Menu, contentDescription = "Open navigation menu")
							}
						}
					},
					actions = headerActions,
				)
			},
		) { padding ->
			Box(
				Modifier
					.fillMaxSize()
					.padding(padding)
					.semantics { contentDescription = "${navigation.destination.label} screen" },
			) { content() }
		}
	}
}

internal fun claraStatusText(rows: List<JsonObject>): String =
	(rows.firstOrNull()?.get("text") as? JsonPrimitive)?.content?.trim()?.takeIf(String::isNotEmpty) ?: "Clara"

private fun issueCountLabel(count: Int): String = if (count > 99) "99+" else count.toString()

@Composable
private fun ClaraPresence(
	statusText: String,
	connection: ConnectionSnapshot,
) {
	val route = routePresentation(connection)
	Row(
		horizontalArrangement = Arrangement.spacedBy(8.dp),
		verticalAlignment = Alignment.CenterVertically,
		modifier = Modifier.semantics { contentDescription = "Connectivity: ${route.label}. Clara status: $statusText" },
	) {
		Box(Modifier.size(8.dp).clip(CircleShape).background(route.colour()))
		Text(
			statusText,
			style = MaterialTheme.typography.bodyMedium.copy(fontWeight = FontWeight.Medium),
			maxLines = 1,
			overflow = TextOverflow.Ellipsis,
		)
	}
}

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
		Box(Modifier.size(6.dp).background(route.colour()))
		Text(route.label, style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
	}
}

@Composable
fun QuietCard(
	modifier: Modifier = Modifier,
	onClick: (() -> Unit)? = null,
	content: @Composable () -> Unit,
) {
	Surface(
		color = Color.Transparent,
		tonalElevation = 0.dp,
		modifier = modifier.fillMaxWidth().then(if (onClick != null) Modifier.clickable(onClick = onClick) else Modifier),
	) {
		Box(Modifier.padding(horizontal = 4.dp, vertical = 8.dp)) { content() }
	}
}
