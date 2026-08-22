package clara.app.ui

import android.content.Context
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material3.Button
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Text
import androidx.compose.material3.TextField
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.dp
import clara.app.system.chat.ChatModel
import clara.app.system.service.DataSyncService
import kotlinx.coroutines.delay

class MainActivity : ComponentActivity() {
	override fun onCreate(savedInstanceState: Bundle?) {
		super.onCreate(savedInstanceState)
		setContent {
			MaterialTheme {
				Scaffold { padding ->
					ClaraApp(modifier = Modifier.padding(padding))
				}
			}
		}
	}
}

@Composable
fun ClaraApp(modifier: Modifier = Modifier) {
	val context = LocalContext.current
	val model = remember(context) { ChatModel(context) }
	var paired by remember { mutableStateOf(DataSyncService.INSTANCE?.isPaired() == true) }
	var boxKey by remember { mutableStateOf("") }
	var user by remember { mutableStateOf("") }
	var host by remember { mutableStateOf("192.168.1.10") }
	var port by remember { mutableStateOf("4100") }
	var pin by remember { mutableStateOf("") }
	var status by remember { mutableStateOf("Not connected") }
	var connected by remember { mutableStateOf(false) }

	// Poll the service (v0: observers need a live service instance; the
	// notification carries the authoritative state in parallel).
	LaunchedEffect(Unit) {
		val service = DataSyncService.INSTANCE
		if (service != null) {
			service.observe { c, err ->
				connected = c
				status = err ?: "Connected"
			}
		}
	}

	if (!paired) {
		PairingPanel(
			boxKey = boxKey,
			onBoxKey = { boxKey = it },
			user = user,
			onUser = { user = it },
			host = host,
			onHost = { host = it },
			port = port,
			onPort = { port = it },
			pin = pin,
			onPin = { pin = it },
			onConnect = {
				DataSyncService.start(context, host, port.toIntOrNull() ?: 4100)
				DataSyncService
					.INSTANCE
					?.connect(boxKey, user, host, port.toIntOrNull() ?: 4100, pin = pin.ifEmpty { null })
				paired = true
			},
		)
	} else {
		ChatScreen(context, model, connected, status)
	}
}

@Composable
fun PairingPanel(
	boxKey: String,
	onBoxKey: (String) -> Unit,
	user: String,
	onUser: (String) -> Unit,
	host: String,
	onHost: (String) -> Unit,
	port: String,
	onPort: (String) -> Unit,
	pin: String,
	onPin: (String) -> Unit,
	onConnect: () -> Unit,
) {
	Column(
		modifier = Modifier.fillMaxSize().padding(24.dp),
		verticalArrangement = Arrangement.spacedBy(10.dp),
	) {
		Text("Connect to Clara", style = MaterialTheme.typography.headlineSmall)
		Text(
			"Box public key (base64) from the Connect screen, your username, the box's LAN address, and the PIN for the first pairing.",
			style = MaterialTheme.typography.bodySmall,
		)
		OutlinedTextField(
			value = boxKey,
			onValueChange = onBoxKey,
			label = { Text("Box public key (b64)") },
			modifier = Modifier.fillMaxWidth(),
		)
		OutlinedTextField(
			value = user,
			onValueChange = onUser,
			label = { Text("User") },
			modifier = Modifier.fillMaxWidth(),
		)
		Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
			OutlinedTextField(
				value = host,
				onValueChange = onHost,
				label = { Text("Host") },
				modifier = Modifier.weight(1f),
			)
			OutlinedTextField(
				value = port,
				onValueChange = onPort,
				label = { Text("Port") },
				modifier = Modifier.width(96.dp),
			)
		}
		OutlinedTextField(
			value = pin,
			onValueChange = onPin,
			label = { Text("PIN (first pairing only)") },
			modifier = Modifier.fillMaxWidth(),
		)
		Button(
			onClick = onConnect,
			enabled = boxKey.isNotBlank() && user.isNotBlank(),
			modifier = Modifier.fillMaxWidth(),
		) { Text("Connect") }
	}
}

@Composable
fun ChatScreen(
	context: Context,
	model: ChatModel,
	connected: Boolean,
	status: String,
) {
	var messages by remember { mutableStateOf(model.messages()) }
	var sessions by remember { mutableStateOf(model.sessions()) }
	var sessionMenuOpen by remember { mutableStateOf(false) }
	var draft by remember { mutableStateOf("") }

	// Attach service listeners once, then poll the mirror (v0).
	LaunchedEffect(Unit) {
		model.attach()
		model.onChange {
			messages = model.messages()
			sessions = model.sessions()
		}
		while (true) {
			messages = model.messages()
			sessions = model.sessions()
			delay(2_000)
		}
	}

	Column(modifier = Modifier.fillMaxSize()) {
		// Status + session bar
		Row(
			Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 8.dp),
			verticalAlignment = Alignment.CenterVertically,
			horizontalArrangement = Arrangement.spacedBy(8.dp),
		) {
			Text(
				text = if (connected) "●" else "○",
				color = if (connected) MaterialTheme.colorScheme.primary else MaterialTheme.colorScheme.error,
			)
			Text(
				text = if (connected) status.take(40) else status,
				style = MaterialTheme.typography.bodySmall,
				modifier = Modifier.weight(1f),
			)
			val current = model.activeSessionId?.let { s -> sessions.firstOrNull { it.id == s }?.name } ?: "New chat"
			Row {
				OutlinedButton(onClick = { sessionMenuOpen = true }) { Text(current) }
				DropdownMenu(expanded = sessionMenuOpen, onDismissRequest = { sessionMenuOpen = false }) {
					DropdownMenuItem(text = { Text("New chat") }, onClick = {
						model.newChat()
						sessionMenuOpen = false
					})
					sessions.forEach { s ->
						DropdownMenuItem(
							text = { Text(s.name) },
							onClick = {
								model.setActiveSession(s.id)
								sessionMenuOpen = false
							},
						)
					}
				}
			}
		}

		// Messages
		LazyColumn(Modifier.weight(1f).fillMaxWidth()) {
			items(messages) { m ->
				MessageBubble(m.role, m.content)
			}
		}

		// Composer
		Row(
			Modifier.fillMaxWidth().padding(8.dp),
			verticalAlignment = Alignment.CenterVertically,
		) {
			TextField(
				value = draft,
				onValueChange = { draft = it },
				modifier = Modifier.weight(1f),
				maxLines = 4,
				placeholder = { Text("Message Clara") },
			)
			Spacer(Modifier.width(12.dp))
			Button(
				onClick = {
					model.send(draft)
					draft = ""
				},
				enabled = draft.isNotBlank(),
			) { Text("Send") }
		}
	}
}

/**
 * Message row: user right, Clara left. v0 is plain text bubbles —
 * markdown/styling is a later pass.
 */
@Composable
fun MessageBubble(
	role: String,
	content: String,
) {
	val isUser = role == "user"
	Row(
		Modifier
			.fillMaxWidth()
			.padding(horizontal = 12.dp, vertical = 3.dp),
		horizontalArrangement = if (isUser) Arrangement.End else Arrangement.Start,
	) {
		Column(
			Modifier.padding(10.dp),
		) {
			if (!isUser) Text("Clara", style = MaterialTheme.typography.labelSmall)
			Text(content, style = MaterialTheme.typography.bodyLarge)
		}
	}
}
