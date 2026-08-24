package clara.app.ui

import android.Manifest
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.BackHandler
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.compose.setContent
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.material3.Button
import androidx.compose.material3.HorizontalDivider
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
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.dp
import androidx.core.content.ContextCompat
import clara.app.system.chat.ChatModel
import clara.app.system.data.ClaraRepository
import clara.app.system.data.ServiceClaraDataSource
import clara.app.system.pipe.PairingInfo
import clara.app.system.pipe.QrPayload
import clara.app.system.service.DataSyncService
import clara.app.ui.components.ClaraShell
import clara.app.ui.design.ClaraTheme
import clara.app.ui.navigation.AppDestination
import clara.app.ui.navigation.NavigationAction
import clara.app.ui.navigation.NavigationReducer
import clara.app.ui.navigation.NavigationState
import clara.app.ui.screens.CalendarScreen
import clara.app.ui.screens.ArtifactsScreen
import clara.app.ui.screens.ChatSurface
import clara.app.ui.screens.ConnectScreen
import clara.app.ui.screens.DiagnosticsScreen
import clara.app.ui.screens.FilesScreen
import clara.app.ui.screens.MoreScreen
import clara.app.ui.screens.MemoryScreen
import clara.app.ui.screens.OverviewScreen
import clara.app.ui.screens.ProfileScreen
import clara.app.ui.screens.SkillsScreen
import clara.app.ui.screens.TodosScreen

class MainActivity : ComponentActivity() {
	private val pairingLink = mutableStateOf<String?>(null)

	override fun onCreate(savedInstanceState: Bundle?) {
		super.onCreate(savedInstanceState)
		pairingLink.value = intent?.dataString
		setContent {
			ClaraTheme {
				Surface(
					modifier = Modifier.fillMaxSize(),
					color = MaterialTheme.colorScheme.background,
					contentColor = MaterialTheme.colorScheme.onBackground,
				) {
					ClaraApp(
						pairingLink = pairingLink.value,
						onPairingLinkConsumed = { pairingLink.value = null },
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
	var paired by remember { mutableStateOf(DataSyncService.hasPairing(context)) }
	var boxKey by remember { mutableStateOf("") }
	var user by remember { mutableStateOf("") }
	var host by remember { mutableStateOf("192.168.1.10") }
	var port by remember { mutableStateOf("4100") }
	var pin by remember { mutableStateOf("") }
	var showScanner by remember { mutableStateOf(false) }
	var scanError by remember { mutableStateOf<String?>(null) }
	var showManual by remember { mutableStateOf(false) }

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

	fun pair(info: PairingInfo) {
		scanError = null
		val onion = info.onion ?: return
		DataSyncService.savePairing(
			context = context,
			boxPubkeyB64 = info.boxPubkeyB64,
			user = "",
			host = info.host,
			port = info.port,
			pairingToken = info.pairingToken,
			onion = onion,
		)
		DataSyncService.start(context)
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
			else -> pair(info)
		}
		onPairingLinkConsumed()
	}

	Box(modifier.fillMaxSize()) {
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
					val targetPort = port.toIntOrNull() ?: 4100
					DataSyncService.savePairing(context, boxKey, user, host, targetPort, pin = pin.ifEmpty { null })
					DataSyncService.start(context, host, targetPort)
					DataSyncService.INSTANCE?.reconfigure()
					paired = true
				},
			)
		} else {
			PairedClaraApp(context, onUnpaired = { paired = false })
		}

		if (showScanner) {
			Box(Modifier.fillMaxSize().background(MaterialTheme.colorScheme.background)) {
				QrScannerView(
					onResult = { raw ->
						val info = QrPayload.parse(raw)
						when {
							info == null -> scanError = "That's not a Clara pairing code"
							info.expired() -> scanError = "The code expired — refresh it on the Connect screen"
							info.onion == null -> scanError = "The box's private route is not ready — refresh and scan again"
							else -> pair(info)
						}
					},
					onCameraError = { message ->
						scanError = "Camera unavailable: $message"
						showScanner = false
					},
				)
				Text(
					"Point the camera at the code on Clara's Connect screen",
					style = MaterialTheme.typography.bodyLarge,
					modifier = Modifier.fillMaxWidth().background(MaterialTheme.colorScheme.background.copy(alpha = 0.86f)).padding(16.dp),
				)
				OutlinedButton(
					onClick = { showScanner = false },
					modifier = Modifier.align(Alignment.BottomCenter).padding(bottom = 32.dp),
				) { Text("Cancel") }
			}
		}
	}
}

@Composable
private fun PairedClaraApp(
	context: Context,
	onUnpaired: () -> Unit,
) {
	val source = remember(context) { ServiceClaraDataSource(context) }
	val repository = remember(source) { ClaraRepository(source) }
	val chat = remember(context) { ChatModel(context) }
	val connection by repository.connection.collectAsState()
	var navigation by remember { mutableStateOf(NavigationState()) }

	DisposableEffect(repository, chat) {
		onDispose {
			repository.close()
			chat.close()
		}
	}
	BackHandler(enabled = !navigation.destination.primary) {
		navigation = NavigationReducer.reduce(navigation, NavigationAction.Back)
	}

	ClaraShell(
		navigation = navigation,
		connection = connection,
		onNavigate = { action -> navigation = NavigationReducer.reduce(navigation, action) },
	) {
		when (navigation.destination) {
			AppDestination.CHAT -> ChatSurface(repository, chat)
			AppDestination.CALENDAR -> CalendarScreen(repository)
			AppDestination.TODOS -> TodosScreen(repository)
			AppDestination.MORE -> MoreScreen { destination ->
				navigation = NavigationReducer.reduce(navigation, NavigationAction.Select(destination))
			}
			AppDestination.OVERVIEW -> OverviewScreen(repository)
			AppDestination.PROFILE -> ProfileScreen(repository)
			AppDestination.CONNECT ->
				ConnectScreen(repository) { targetContext ->
					repository.close()
					chat.close()
					DataSyncService.unpair(targetContext)
					onUnpaired()
				}
			AppDestination.DIAGNOSTICS -> DiagnosticsScreen(repository)
			AppDestination.FILES -> FilesScreen(repository)
			AppDestination.ARTIFACTS -> ArtifactsScreen(repository)
			AppDestination.MEMORY -> MemoryScreen(repository)
			AppDestination.SKILLS -> SkillsScreen(repository)
			else -> NativeDetailWorkSurface(navigation.destination)
		}
	}
}

@Composable
private fun NativeDetailWorkSurface(destination: AppDestination) {
	Column(
		Modifier.fillMaxSize().padding(24.dp),
		verticalArrangement = Arrangement.Center,
		horizontalAlignment = Alignment.CenterHorizontally,
	) {
		Text(destination.label, style = MaterialTheme.typography.headlineSmall)
		Text(
			"This native surface is being connected to Clara Core in the current build.",
			style = MaterialTheme.typography.bodyMedium,
			color = MaterialTheme.colorScheme.onSurfaceVariant,
		)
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
		Button(onClick = onScanClick, modifier = Modifier.fillMaxWidth()) { Text("Scan QR code") }
		scanError?.let { Text(it, color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.bodySmall) }
		HorizontalDivider()
		TextButton(onClick = { onToggleManual(!showManual) }) {
			Text(if (showManual) "Hide manual pairing" else "Manual pairing (advanced)")
		}
		if (showManual) {
			Text(
				"Recovery path only — box public key, your username, the box's LAN address, and the PIN for first pairing.",
				style = MaterialTheme.typography.bodySmall,
			)
			OutlinedTextField(boxKey, onBoxKey, label = { Text("Box public key (base64)") }, modifier = Modifier.fillMaxWidth())
			OutlinedTextField(user, onUser, label = { Text("User") }, modifier = Modifier.fillMaxWidth())
			Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
				OutlinedTextField(host, onHost, label = { Text("Host") }, modifier = Modifier.weight(1f))
				OutlinedTextField(port, onPort, label = { Text("Port") }, modifier = Modifier.width(96.dp))
			}
			OutlinedTextField(pin, onPin, label = { Text("PIN (first pairing only)") }, modifier = Modifier.fillMaxWidth())
			Button(
				onClick = onManualConnect,
				enabled = boxKey.isNotBlank() && user.isNotBlank(),
				modifier = Modifier.fillMaxWidth(),
			) { Text("Connect") }
		}
	}
}
