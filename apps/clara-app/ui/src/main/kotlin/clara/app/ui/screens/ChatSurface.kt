package clara.app.ui.screens

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.outlined.Send
import androidx.compose.material.icons.outlined.AddComment
import androidx.compose.material.icons.outlined.Archive
import androidx.compose.material.icons.outlined.DeleteOutline
import androidx.compose.material.icons.outlined.FavoriteBorder
import androidx.compose.material.icons.outlined.MoreVert
import androidx.compose.material.icons.outlined.StopCircle
import androidx.compose.material.icons.outlined.ThumbDownOffAlt
import androidx.compose.material.icons.outlined.ThumbUpOffAlt
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.FilledIconButton
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.unit.dp
import clara.app.system.chat.ChatController
import clara.app.system.chat.ChatMsg
import clara.app.system.chat.ChatPart
import clara.app.system.chat.ChatSession
import clara.app.system.data.ClaraRepository
import clara.app.system.service.DataSyncService
import clara.app.ui.components.QuietCard
import clara.app.ui.model.string
import kotlinx.coroutines.delay
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

private data class AgentChoice(
	val id: String,
	val name: String,
)

@Composable
fun ChatSurface(
	repository: ClaraRepository,
	controller: ChatController,
) {
	val mirrorRevision by DataSyncService.dataRevision.collectAsState()
	var liveRevision by remember { mutableIntStateOf(0) }
	var sessionMenu by remember { mutableStateOf(false) }
	var actionsMenu by remember { mutableStateOf(false) }
	var rename by remember { mutableStateOf(false) }
	var renameValue by remember { mutableStateOf("") }
	var deleteSession by remember { mutableStateOf(false) }
	var agentDialog by remember { mutableStateOf(false) }
	var agents by remember { mutableStateOf<List<AgentChoice>>(emptyList()) }
	var draft by remember(controller.activeSessionId) { mutableStateOf(controller.draft()) }

	DisposableEffect(controller) {
		val detachEvents = controller.attach()
		val detachChange = controller.onChange { liveRevision += 1 }
		onDispose {
			detachEvents()
			detachChange()
		}
	}
	LaunchedEffect(draft, controller.activeSessionId) {
		delay(250)
		controller.updateDraft(draft)
	}
	LaunchedEffect(Unit) {
		repository.read("agents.list").getOrNull()?.let { value ->
			agents =
				(value as? JsonArray)
					?.mapNotNull { element ->
						val row = element as? JsonObject ?: return@mapNotNull null
						AgentChoice(row.string("id") ?: return@mapNotNull null, row.string("name") ?: "Agent")
					}
					.orEmpty()
		}
	}

	val sessions = remember(mirrorRevision, liveRevision) { controller.sessions() }
	val messages = remember(mirrorRevision, liveRevision, controller.activeSessionId) { controller.messages() }
	val active = controller.activeSessionId
	val activeName = sessions.firstOrNull { it.id == active }?.name ?: "New chat"
	val running =
		remember(mirrorRevision, active) {
			active != null &&
				repository.rows("runs").any { row ->
					row.string("ref_id") == active && row.string("status") == "running"
				}
		}

	Column(Modifier.fillMaxSize()) {
		Row(
			Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 6.dp),
			verticalAlignment = Alignment.CenterVertically,
		) {
			Box {
				OutlinedButton(onClick = { sessionMenu = true }) { Text(activeName, maxLines = 1) }
				DropdownMenu(expanded = sessionMenu, onDismissRequest = { sessionMenu = false }) {
					DropdownMenuItem(
						text = { Text("New chat") },
						leadingIcon = { Icon(Icons.Outlined.AddComment, null) },
						onClick = {
							controller.newChat()
							draft = controller.draft()
							sessionMenu = false
						},
					)
					sessions.forEach { session ->
						DropdownMenuItem(
							text = { Text(session.name) },
							onClick = {
								controller.setActiveSession(session.id)
								draft = controller.draft()
								sessionMenu = false
							},
						)
					}
				}
			}
			Spacer(Modifier.weight(1f))
			if (running && active != null) {
				IconButton(onClick = { repository.mutate("chat.stop", buildJsonObject { put("sessionId", active) }) }) {
					Icon(Icons.Outlined.StopCircle, contentDescription = "Stop Clara")
				}
			}
			Box {
				IconButton(onClick = { actionsMenu = true }, enabled = active != null) {
					Icon(Icons.Outlined.MoreVert, contentDescription = "Chat actions")
				}
				DropdownMenu(expanded = actionsMenu, onDismissRequest = { actionsMenu = false }) {
					DropdownMenuItem(text = { Text("Rename") }, onClick = { renameValue = activeName; rename = true; actionsMenu = false })
					DropdownMenuItem(text = { Text("Choose agent") }, onClick = { agentDialog = true; actionsMenu = false })
					DropdownMenuItem(
						text = { Text("Compact history") },
						onClick = { active?.let { repository.mutate("session.compact", buildJsonObject { put("sessionId", it) }) }; actionsMenu = false },
					)
					DropdownMenuItem(
						text = { Text("Archive") },
						leadingIcon = { Icon(Icons.Outlined.Archive, null) },
						onClick = {
							active?.let { repository.mutate("session.archive", buildJsonObject { put("sessionId", it); put("archived", true) }) }
							controller.newChat()
							actionsMenu = false
						},
					)
					DropdownMenuItem(
						text = { Text("Delete", color = MaterialTheme.colorScheme.error) },
						leadingIcon = { Icon(Icons.Outlined.DeleteOutline, null, tint = MaterialTheme.colorScheme.error) },
						onClick = { deleteSession = true; actionsMenu = false },
					)
				}
			}
		}
		HorizontalDivider()
		if (messages.isEmpty()) {
			Column(
				Modifier.weight(1f).fillMaxWidth().padding(28.dp),
				verticalArrangement = Arrangement.Center,
			) {
				Text("What are we working on?", style = MaterialTheme.typography.headlineSmall)
				Text(
					"Ask Clara, continue an old thread, or work with the tools on your box.",
					style = MaterialTheme.typography.bodyLarge,
					color = MaterialTheme.colorScheme.onSurfaceVariant,
				)
			}
		} else {
			LazyColumn(
				modifier = Modifier.weight(1f).fillMaxWidth(),
				verticalArrangement = Arrangement.spacedBy(6.dp),
			) {
				items(messages, key = { it.id }) { message -> ChatMessageRow(repository, message) }
			}
		}
		Row(
			Modifier.fillMaxWidth().padding(10.dp),
			verticalAlignment = Alignment.Bottom,
			horizontalArrangement = Arrangement.spacedBy(8.dp),
		) {
			OutlinedTextField(
				value = draft,
				onValueChange = { draft = it },
				modifier = Modifier.weight(1f),
				placeholder = { Text(if (running) "Steer Clara…" else "Message Clara…") },
				minLines = 1,
				maxLines = 6,
			)
			FilledIconButton(
				onClick = {
					val text = draft.trim()
					if (running && active != null) {
						repository.mutate("chat.steer", buildJsonObject { put("sessionId", active); put("content", text) })
					} else {
						controller.send(text)
					}
					draft = ""
					controller.updateDraft("")
				},
				enabled = draft.isNotBlank(),
			) { Icon(Icons.AutoMirrored.Outlined.Send, contentDescription = if (running) "Steer Clara" else "Send message") }
		}
	}

	if (rename) {
		AlertDialog(
			onDismissRequest = { rename = false },
			title = { Text("Rename chat") },
			text = { OutlinedTextField(renameValue, { renameValue = it }, label = { Text("Name") }) },
			confirmButton = {
				Button(
					onClick = { active?.let { repository.mutate("session.rename", buildJsonObject { put("sessionId", it); put("name", renameValue.trim()) }) }; rename = false },
					enabled = renameValue.isNotBlank(),
				) { Text("Save") }
			},
			dismissButton = { TextButton(onClick = { rename = false }) { Text("Cancel") } },
		)
	}
	if (deleteSession) {
		AlertDialog(
			onDismissRequest = { deleteSession = false },
			title = { Text("Delete this chat?") },
			text = { Text("The conversation and its messages will be removed from Clara.") },
			confirmButton = {
				TextButton(onClick = {
					active?.let { repository.mutate("session.delete", buildJsonObject { put("sessionId", it) }) }
					controller.newChat()
					deleteSession = false
				}) { Text("Delete", color = MaterialTheme.colorScheme.error) }
			},
			dismissButton = { TextButton(onClick = { deleteSession = false }) { Text("Cancel") } },
		)
	}
	if (agentDialog) {
		AlertDialog(
			onDismissRequest = { agentDialog = false },
			title = { Text("Agent for this chat") },
			text = {
				Column {
					AgentChoiceRow("Default", null) { active?.let { repository.mutate("session.agent", buildJsonObject { put("sessionId", it); put("agentId", kotlinx.serialization.json.JsonNull) }) }; agentDialog = false }
					agents.forEach { agent -> AgentChoiceRow(agent.name, agent.id) { active?.let { repository.mutate("session.agent", buildJsonObject { put("sessionId", it); put("agentId", agent.id) }) }; agentDialog = false } }
				}
			},
			confirmButton = {},
			dismissButton = { TextButton(onClick = { agentDialog = false }) { Text("Cancel") } },
		)
	}
}

@Composable
private fun AgentChoiceRow(
	name: String,
	id: String?,
	onClick: () -> Unit,
) {
	Row(Modifier.fillMaxWidth().clickable(onClick = onClick).padding(vertical = 14.dp)) {
		Text(name, modifier = Modifier.weight(1f))
		id?.let { Text(it, style = MaterialTheme.typography.labelSmall) }
	}
}

@Composable
private fun ChatMessageRow(
	repository: ClaraRepository,
	message: ChatMsg,
) {
	val user = message.role == "user"
	Row(
		Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 3.dp),
		horizontalArrangement = if (user) Arrangement.End else Arrangement.Start,
	) {
		Surface(
			shape = RoundedCornerShape(8.dp),
			color = if (user) MaterialTheme.colorScheme.primaryContainer else MaterialTheme.colorScheme.surface,
			border = if (user) null else androidx.compose.foundation.BorderStroke(1.dp, MaterialTheme.colorScheme.outline.copy(alpha = 0.32f)),
			modifier = Modifier.widthIn(max = 560.dp),
		) {
			Column(Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
				if (!user) Text("CLARA", style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.primary)
				if (message.content.isNotBlank()) Text(message.content, style = MaterialTheme.typography.bodyLarge)
				message.parts.forEach { part ->
					when (part) {
						is ChatPart.Image -> QuietCard { Text("Image · ${part.filename}", style = MaterialTheme.typography.labelMedium) }
						is ChatPart.Tool -> ToolPart(part)
					}
				}
				if (!user && message.id.toIntOrNull() != null) {
					Row(horizontalArrangement = Arrangement.spacedBy(2.dp)) {
						ReactionButton(Icons.Outlined.ThumbUpOffAlt, "Helpful") { react(repository, message, "thumbs_up") }
						ReactionButton(Icons.Outlined.ThumbDownOffAlt, "Not helpful") { react(repository, message, "thumbs_down") }
						ReactionButton(Icons.Outlined.FavoriteBorder, "Heart") { react(repository, message, "heart") }
					}
				}
				if (message.pending) Text("QUEUED", style = MaterialTheme.typography.labelSmall)
			}
		}
	}
}

@Composable
private fun ToolPart(part: ChatPart.Tool) {
	var expanded by remember { mutableStateOf(false) }
	Surface(
		shape = MaterialTheme.shapes.small,
		color = MaterialTheme.colorScheme.surfaceVariant,
		modifier = Modifier.fillMaxWidth().clickable { expanded = !expanded },
	) {
		Column(Modifier.padding(10.dp)) {
			Text(
				(if (part.result) "Result · " else "Used · ") + part.name,
				style = MaterialTheme.typography.labelMedium,
				color = if (part.error) MaterialTheme.colorScheme.error else MaterialTheme.colorScheme.onSurfaceVariant,
			)
			if (expanded && part.detail.isNotBlank()) {
				Text(part.detail, fontFamily = FontFamily.Monospace, style = MaterialTheme.typography.bodyMedium)
			}
		}
	}
}

@Composable
private fun ReactionButton(
	icon: androidx.compose.ui.graphics.vector.ImageVector,
	label: String,
	onClick: () -> Unit,
) {
	IconButton(onClick = onClick) { Icon(icon, contentDescription = label) }
}

private fun react(
	repository: ClaraRepository,
	message: ChatMsg,
	type: String,
) {
	repository.mutate(
		"message.react",
		buildJsonObject {
			put("messageId", message.id.toInt())
			put("type", type)
		},
	)
}
