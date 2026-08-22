package clara.app.ui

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
import clara.app.system.service.DataSyncService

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
	var paired by remember { mutableStateOf(DataSyncService.INSTANCE?.isPaired() == true) }
	var boxKey by remember { mutableStateOf("") }
	var user by remember { mutableStateOf(DataSyncService.INSTANCE?.let { "" } ?: "") }
	var host by remember { mutableStateOf("192.168.1.10") }
	var port by remember { mutableStateOf("4100") }
	var pin by remember { mutableStateOf("") }
	var status by remember { mutableStateOf("Not connected") }
	var connected by remember { mutableStateOf(false) }
	var messages by remember { mutableStateOf<List<String>>(emptyList()) }
	var draft by remember { mutableStateOf("") }

	// Poll the service (v0: observer registration needs a bound service; the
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
		Column(
			modifier = modifier.fillMaxSize(),
			verticalArrangement = Arrangement.spacedBy(12.dp),
		) {
			Text(
				text = if (connected) "Connected" else status,
				color = if (connected) MaterialTheme.colorScheme.primary else MaterialTheme.colorScheme.error,
				style = MaterialTheme.typography.titleMedium,
				modifier = Modifier.padding(horizontal = 16.dp),
			)
			ChatPanel(
				context = context,
				messages = messages,
				draft = draft,
				onDraft = { draft = it },
			)
		}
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
fun ChatPanel(
	context: android.content.Context,
	messages: List<String>,
	draft: String,
	onDraft: (String) -> Unit,
) {
	Column(Modifier.fillMaxSize()) {
		LazyColumn(Modifier.weight(1f)) {
			items(messages) { m ->
				Text(
					m,
					modifier = Modifier.padding(horizontal = 16.dp, vertical = 2.dp),
					style = MaterialTheme.typography.bodyMedium,
				)
			}
		}
		Row(
			Modifier.fillMaxWidth().padding(8.dp),
			verticalAlignment = Alignment.CenterVertically,
		) {
			TextField(
				value = draft,
				onValueChange = onDraft,
				modifier = Modifier.weight(1f),
				maxLines = 4,
			)
			Spacer(Modifier.width(20.dp))
			OutlinedButton(onClick = { context.let { /* v0: re-read mirror via parent */ } }) { Text("Refresh") }
		}
	}
}
