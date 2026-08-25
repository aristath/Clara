package clara.app.ui.screens

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.AccountCircle
import androidx.compose.material.icons.outlined.Build
import androidx.compose.material.icons.outlined.Dashboard
import androidx.compose.material.icons.outlined.Description
import androidx.compose.material.icons.outlined.Devices
import androidx.compose.material.icons.outlined.Extension
import androidx.compose.material.icons.outlined.Image
import androidx.compose.material.icons.outlined.Memory
import androidx.compose.material.icons.outlined.Settings
import androidx.compose.material.icons.outlined.Storage
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.unit.dp
import clara.app.ui.components.QuietCard
import clara.app.ui.navigation.AppDestination

private data class MoreItem(
	val destination: AppDestination,
	val description: String,
	val icon: ImageVector,
)

private val moreItems =
	listOf(
		MoreItem(AppDestination.OVERVIEW, "What needs attention now", Icons.Outlined.Dashboard),
		MoreItem(AppDestination.PROFILE, "You and Clara's identity", Icons.Outlined.AccountCircle),
		MoreItem(AppDestination.FILES, "Browse and edit Clara's workspace", Icons.Outlined.Description),
		MoreItem(AppDestination.ARTIFACTS, "Images and generated material", Icons.Outlined.Image),
		MoreItem(AppDestination.MEMORY, "Search and shape long-term memory", Icons.Outlined.Memory),
		MoreItem(AppDestination.SKILLS, "Instructions and tool policies", Icons.Outlined.Extension),
		MoreItem(AppDestination.SETTINGS, "Models, context, tools, and autonomy", Icons.Outlined.Settings),
		MoreItem(AppDestination.CONNECT, "Routes and paired devices", Icons.Outlined.Devices),
		MoreItem(AppDestination.DIAGNOSTICS, "Health, services, and transport", Icons.Outlined.Build),
	)

@Composable
fun MoreScreen(onOpen: (AppDestination) -> Unit) {
	LazyColumn(
		modifier = Modifier.fillMaxSize().padding(horizontal = 16.dp).testTag("more-list"),
		verticalArrangement = Arrangement.spacedBy(10.dp),
	) {
		item {
			Column(Modifier.padding(top = 12.dp, bottom = 6.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
				Text("The rest of Clara", style = MaterialTheme.typography.headlineSmall)
				Text(
					"Every box capability stays within reach; nothing here opens a web view.",
					style = MaterialTheme.typography.bodyMedium,
					color = MaterialTheme.colorScheme.onSurfaceVariant,
				)
			}
		}
		items(moreItems, key = { it.destination.name }) { item ->
			QuietCard(onClick = { onOpen(item.destination) }) {
				Row(horizontalArrangement = Arrangement.spacedBy(14.dp), verticalAlignment = Alignment.CenterVertically) {
					Icon(item.icon, contentDescription = null, tint = MaterialTheme.colorScheme.primary)
					Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
						Text(item.destination.label, style = MaterialTheme.typography.titleMedium)
						Text(
							item.description,
							style = MaterialTheme.typography.bodyMedium,
							color = MaterialTheme.colorScheme.onSurfaceVariant,
						)
					}
				}
			}
		}
		item { androidx.compose.foundation.layout.Spacer(Modifier.padding(bottom = 8.dp)) }
	}
}
