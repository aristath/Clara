package clara.app.ui.components

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.outlined.ArrowBack
import androidx.compose.material.icons.outlined.CalendarMonth
import androidx.compose.material.icons.outlined.CheckCircleOutline
import androidx.compose.material.icons.outlined.ChatBubbleOutline
import androidx.compose.material.icons.outlined.MoreHoriz
import androidx.compose.material.icons.outlined.SyncProblem
import androidx.compose.material3.Badge
import androidx.compose.material3.BadgedBox
import androidx.compose.material3.CenterAlignedTopAppBar
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.NavigationBar
import androidx.compose.material3.NavigationBarItem
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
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

data class RoutePresentation(
	val label: String,
	val colour: Color,
)

fun routePresentation(connection: ConnectionSnapshot): RoutePresentation =
	when {
		connection.connected && connection.route == "TOR" -> RoutePresentation("Private route", Moss)
		connection.connected -> RoutePresentation("On this network", Moss)
		connection.message?.contains("Tor", ignoreCase = true) == true -> RoutePresentation("Starting private route", Amber)
		connection.message?.contains("connect", ignoreCase = true) == true -> RoutePresentation("Syncing", Amber)
		else -> RoutePresentation("Offline", Coral)
	}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun ClaraShell(
	navigation: NavigationState,
	connection: ConnectionSnapshot,
	syncIssueCount: Int = 0,
	onNavigate: (NavigationAction) -> Unit,
	content: @Composable () -> Unit,
) {
	val detail = !navigation.destination.primary
	Scaffold(
		topBar = {
			CenterAlignedTopAppBar(
				title = {
					Column(horizontalAlignment = Alignment.CenterHorizontally) {
						Text(navigation.destination.label, maxLines = 1, overflow = TextOverflow.Ellipsis)
						ConnectionLabel(connection)
					}
				},
				navigationIcon = {
					if (detail) {
						IconButton(onClick = { onNavigate(NavigationAction.Back) }) {
							Icon(Icons.AutoMirrored.Outlined.ArrowBack, contentDescription = "Back to More")
						}
					}
				},
				actions = {
					if (syncIssueCount > 0 && navigation.destination != AppDestination.DIAGNOSTICS) {
						IconButton(onClick = { onNavigate(NavigationAction.Select(AppDestination.DIAGNOSTICS)) }) {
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
		bottomBar = {
			NavigationBar {
				PrimaryDestination(AppDestination.CHAT, Icons.Outlined.ChatBubbleOutline, navigation, onNavigate)
				PrimaryDestination(AppDestination.CALENDAR, Icons.Outlined.CalendarMonth, navigation, onNavigate)
				PrimaryDestination(AppDestination.TODOS, Icons.Outlined.CheckCircleOutline, navigation, onNavigate)
				PrimaryDestination(AppDestination.MORE, Icons.Outlined.MoreHoriz, navigation, onNavigate)
			}
		},
	) { padding ->
		Row(Modifier.fillMaxSize().padding(padding)) {
			ClaraThread(connection)
			Box(Modifier.weight(1f).fillMaxHeight()) { content() }
		}
	}
}

internal fun syncIssueDescription(count: Int): String =
	if (count == 1) "1 change needs attention. Open Diagnostics" else "$count changes need attention. Open Diagnostics"

@Composable
private fun ConnectionLabel(connection: ConnectionSnapshot) {
	val route = routePresentation(connection)
	Row(
		horizontalArrangement = Arrangement.spacedBy(5.dp),
		verticalAlignment = Alignment.CenterVertically,
		modifier = Modifier.semantics { contentDescription = "Connection: ${route.label}" },
	) {
		Box(Modifier.size(6.dp).background(route.colour))
		Text(route.label, style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
	}
}

@Composable
private fun RowScope.PrimaryDestination(
	destination: AppDestination,
	icon: ImageVector,
	navigation: NavigationState,
	onNavigate: (NavigationAction) -> Unit,
) {
	val selected =
		if (destination == AppDestination.MORE) {
			navigation.destination == AppDestination.MORE || !navigation.destination.primary
		} else {
			navigation.destination == destination
		}
	NavigationBarItem(
		selected = selected,
		onClick = { onNavigate(NavigationAction.Select(destination)) },
		icon = { Icon(icon, contentDescription = null) },
		label = { Text(destination.label) },
	)
}

@Composable
private fun ClaraThread(connection: ConnectionSnapshot) {
	val route = routePresentation(connection)
	Box(
		Modifier
			.fillMaxHeight()
			.width(4.dp)
			.background(route.colour.copy(alpha = if (connection.connected) 0.92f else 0.62f))
			.semantics { contentDescription = "Clara thread: ${route.label}" },
	)
}

@Composable
fun QuietCard(
	onClick: (() -> Unit)? = null,
	content: @Composable () -> Unit,
) {
	Surface(
		shape = MaterialTheme.shapes.medium,
		tonalElevation = 0.dp,
		border = androidx.compose.foundation.BorderStroke(1.dp, MaterialTheme.colorScheme.outline.copy(alpha = 0.38f)),
		modifier = Modifier.fillMaxWidth().then(if (onClick != null) Modifier.clickable(onClick = onClick) else Modifier),
	) {
		Box(Modifier.padding(16.dp)) { content() }
	}
}
