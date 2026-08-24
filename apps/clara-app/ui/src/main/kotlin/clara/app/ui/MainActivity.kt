package clara.app.ui

import android.Manifest
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.compose.setContent
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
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
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TextField
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.dp
import androidx.core.content.ContextCompat
import clara.app.system.chat.ChatModel
import clara.app.system.pipe.PairingInfo
import clara.app.system.pipe.QrPayload
import clara.app.system.service.DataSyncService
import kotlinx.coroutines.delay

class MainActivity : ComponentActivity() {
	private val pairingLink = mutableStateOf<String?>(null)

	override fun onCreate(savedInstanceState: Bundle?) {
		super.onCreate(savedInstanceState)
		pairingLink.value = intent?.dataString
		setContent {
			MaterialTheme {
				Scaffold { padding ->
					ClaraApp(
						pairingLink = pairingLink.value,
						onPairingLinkConsumed = { pairingLink.value = null },
						modifier = Modifier.padding(padding),
					)
				}
			}
		}
	}

	override fun onNewIntent(intent: Intent) {
		super.onNewIntent(intent)
		setIntent(intent)
		pairingLink.value = intent.dataString
	}
}

@Composable
fun ClaraApp(
	pairingLink: String? = null,
	onPairingLinkConsumed: () -> Unit = {},
	modifier: Modifier = Modifier,
) {
	val context = LocalContext.current
	val model = remember(context) { ChatModel(context) }
	// Pairing is persisted (prefs) — a reopened app goes straight to chat and
	// resumes the dial, no re-scan.
	var paired by remember { mutableStateOf(DataSyncService.hasPairing(context)) }
	var boxKey by remember { mutableStateOf("") }
	var user by remember { mutableStateOf("") }
	var host by remember { mutableStateOf("192.168.1.10") }
	var port by remember { mutableStateOf("4100") }
	var pin by remember { mutableStateOf("") }
	var status by remember { mutableStateOf("Not connected") }
	var connected by remember { mutableStateOf(false) }
	var showScanner by remember { mutableStateOf(false) }
	var scanError by remember { mutableStateOf<String?>(null) }
	var showManual by remember { mutableStateOf(false) }

	// Companion-level connection state — observable before the service
	// instance exists (FGS start is async), so the dot never gets stuck.
	val obs: (Boolean, String?) -> Unit =
		remember {
			{ c, err ->
				connected = c
				status = err ?: "Connected"
			}
		}
	DisposableEffect(Unit) {
		DataSyncService.observe(obs)
		onDispose { DataSyncService.unobserve(obs) }
	}

	// Reopen of a paired app: bring the sync service (and its dial) back.
	LaunchedEffect(paired) {
		if (paired) DataSyncService.start(context)
	}

	val cameraPermission =
		rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
			if (granted) {
				showScanner = true
			} else {
				scanError = "Camera permission is required to scan the pairing code"
			}
		}

	fun pairFromScan(info: PairingInfo) {
		scanError = null
		// Persist BEFORE the FGS exists (its start is async): the dial reads
		// the box key + one-time token from prefs at auth time.
		val onion = info.onion ?: return
		DataSyncService
			.savePairing(
				context,
				info.boxPubkeyB64,
				user = "",
				host = info.host,
				port = info.port,
				pairingToken = info.pairingToken,
				onion = onion,
			)
		// Start the saved direct-to-Tor route ladder. Both endpoints are pinned
		// to the same box identity, so a LAN hint never becomes a trust anchor.
		DataSyncService.start(context)
		// If a service instance is already running (re-pair), make it re-dial.
		DataSyncService.INSTANCE?.reconfigure()
		showScanner = false
		paired = true
	}

	LaunchedEffect(pairingLink) {
		val raw = pairingLink ?: return@LaunchedEffect
		val info = QrPayload.parse(raw)
		when {
			paired -> scanError = "This phone is already paired. Disconnect it before pairing with another box."
			info == null -> scanError = "That pairing link is not valid"
			info.expired() -> scanError = "The pairing link expired — refresh it on Clara's Connect screen"
			info.onion == null -> scanError = "Clara's private route is not ready — refresh the link"
			else -> pairFromScan(info)
		}
		onPairingLinkConsumed()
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
			scanError = scanError,
			showManual = showManual,
			onToggleManual = { showManual = it },
			onScanClick = {
				scanError = null
				if (ContextCompat.checkSelfPermission(context, Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED) {
					showScanner = true
				} else {
					cameraPermission.launch(Manifest.permission.CAMERA)
				}
			},
			onManualConnect = {
				val p = port.toIntOrNull() ?: 4100
				DataSyncService
					.savePairing(context, boxKey, user, host, p, pin = pin.ifEmpty { null })
				DataSyncService.start(context, host, p)
				DataSyncService.INSTANCE?.reconfigure()
				paired = true
			},
		)
	} else {
		ChatScreen(context, model, connected, status)
	}

	if (showScanner) {
		Box(modifier = Modifier.fillMaxSize().background(MaterialTheme.colorScheme.background)) {
			QrScannerView(
				onResult = { raw ->
					val info = QrPayload.parse(raw)
					when {
						info == null -> scanError = "That's not a Clara pairing code"
						info.expired() -> scanError = "The code expired — refresh it on the Connect screen"
						info.onion == null -> scanError = "The box's Tor hasn't published yet — refresh the QR and scan again"
						else -> pairFromScan(info)
					}
				},
				onCameraError = { msg ->
					scanError = "Camera unavailable: $msg"
					showScanner = false
				},
			)
			Column(Modifier.fillMaxWidth().padding(16.dp)) {
				Text("Point the camera at the QR on Clara's Connect screen", style = MaterialTheme.typography.bodyLarge)
			}
			Row(
				modifier = Modifier.fillMaxWidth().align(Alignment.BottomCenter).padding(bottom = 32.dp),
				horizontalArrangement = Arrangement.Center,
			) {
				OutlinedButton(onClick = { showScanner = false }) { Text("Cancel") }
			}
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
	scanError: String?,
	showManual: Boolean,
	onToggleManual: (Boolean) -> Unit,
	onScanClick: () -> Unit,
	onManualConnect: () -> Unit,
) {
	Column(
		modifier = Modifier.fillMaxSize().padding(24.dp),
		verticalArrangement = Arrangement.spacedBy(10.dp),
	) {
		Text("Connect to Clara", style = MaterialTheme.typography.headlineSmall)
		Text(
			"Open Clara's web UI → Connect, then scan the code. Scanning is the whole pairing — nothing else to enter.",
			style = MaterialTheme.typography.bodySmall,
		)
		Button(
			onClick = onScanClick,
			modifier = Modifier.fillMaxWidth(),
		) {
			Text("Scan QR code")
		}
		scanError?.let { Text(it, color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.bodySmall) }
		HorizontalDivider()
		TextButton(onClick = { onToggleManual(!showManual) }) {
			Text(if (showManual) "Hide manual pairing" else "Manual pairing (advanced)")
		}
		if (showManual) {
			Text(
				"Recovery path only — box public key (base64) from the Connect screen, your username, the box's LAN address, and the PIN for the first pairing.",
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
				onClick = onManualConnect,
				enabled = boxKey.isNotBlank() && user.isNotBlank(),
				modifier = Modifier.fillMaxWidth(),
			) { Text("Connect") }
		}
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
