package clara.app.ui.components

import androidx.compose.foundation.layout.Box
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.AddComment
import androidx.compose.material.icons.outlined.Archive
import androidx.compose.material.icons.outlined.DeleteOutline
import androidx.compose.material.icons.outlined.MoreVert
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue

enum class ChatHeaderAction {
	NEW_CHAT,
	SETTINGS,
	RENAME,
	CHOOSE_AGENT,
	USE_SKILL,
	COMPACT,
	CLEAR,
	ARCHIVE,
	DELETE,
}

data class ChatHeaderState(
	val hasActiveChat: Boolean = false,
	val archived: Boolean = false,
)

@Composable
fun ChatHeaderMenu(
	state: ChatHeaderState,
	onAction: (ChatHeaderAction) -> Unit,
) {
	var expanded by remember { mutableStateOf(false) }
	fun choose(action: ChatHeaderAction) {
		expanded = false
		onAction(action)
	}

	Box {
		IconButton(onClick = { expanded = true }) {
			Icon(Icons.Outlined.MoreVert, contentDescription = "Chat actions")
		}
		DropdownMenu(expanded = expanded, onDismissRequest = { expanded = false }) {
			DropdownMenuItem(
				text = { Text("New chat") },
				leadingIcon = { Icon(Icons.Outlined.AddComment, contentDescription = null) },
				onClick = { choose(ChatHeaderAction.NEW_CHAT) },
			)
			HorizontalDivider()
			DropdownMenuItem(text = { Text("Chat settings") }, onClick = { choose(ChatHeaderAction.SETTINGS) })
			DropdownMenuItem(
				text = { Text("Rename") },
				onClick = { choose(ChatHeaderAction.RENAME) },
				enabled = state.hasActiveChat,
			)
			DropdownMenuItem(
				text = { Text("Choose agent") },
				onClick = { choose(ChatHeaderAction.CHOOSE_AGENT) },
				enabled = state.hasActiveChat,
			)
			DropdownMenuItem(text = { Text("Use a skill next") }, onClick = { choose(ChatHeaderAction.USE_SKILL) })
			DropdownMenuItem(
				text = { Text("Compact history") },
				onClick = { choose(ChatHeaderAction.COMPACT) },
				enabled = state.hasActiveChat,
			)
			DropdownMenuItem(
				text = { Text("Clear messages") },
				onClick = { choose(ChatHeaderAction.CLEAR) },
				enabled = state.hasActiveChat,
			)
			DropdownMenuItem(
				text = { Text(if (state.archived) "Restore from archive" else "Archive") },
				leadingIcon = { Icon(Icons.Outlined.Archive, contentDescription = null) },
				onClick = { choose(ChatHeaderAction.ARCHIVE) },
				enabled = state.hasActiveChat,
			)
			DropdownMenuItem(
				text = { Text("Delete", color = MaterialTheme.colorScheme.error) },
				leadingIcon = { Icon(Icons.Outlined.DeleteOutline, contentDescription = null, tint = MaterialTheme.colorScheme.error) },
				onClick = { choose(ChatHeaderAction.DELETE) },
				enabled = state.hasActiveChat,
			)
		}
	}
}
