package clara.app.ui.screens

import android.Manifest
import android.content.Context
import android.content.pm.PackageManager
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.DeleteOutline
import androidx.compose.material.icons.outlined.Lock
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.unit.dp
import androidx.core.content.ContextCompat
import clara.app.system.data.ClaraRepository
import clara.app.system.service.DataSyncService
import clara.app.ui.components.QuietCard
import clara.app.ui.model.arrayValue
import clara.app.ui.model.bool
import clara.app.ui.model.int
import clara.app.ui.model.long
import clara.app.ui.model.string
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlinx.coroutines.launch
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter

data class ConnectStatus(
	val enabled: Boolean,
	val port: Int?,
	val rungs: List<String>,
	val cloudflare: CloudflareStatus?,
)

data class CloudflareStatus(
	val enabled: Boolean,
	val host: String?,
	val path: String?,
	val user: String?,
)

data class PairedDevice(
	val id: Int,
	val label: String,
	val user: String,
	val pubkey: String,
	val createdAt: Long,
	val lastSeen: Long?,
	val revoked: Boolean,
)

fun parseConnectStatus(value: JsonObject?): ConnectStatus? {
	value ?: return null
	return ConnectStatus(
		enabled = value.bool("enabled") ?: false,
		port = value.int("port"),
		rungs = value.arrayValue("rungs")?.mapNotNull { (it as? kotlinx.serialization.json.JsonPrimitive)?.content }.orEmpty(),
		cloudflare =
			(value["cloudflare"] as? JsonObject)?.let { cloudflare ->
				CloudflareStatus(
					enabled = cloudflare.bool("enabled") ?: false,
					host = cloudflare.string("host"),
					path = cloudflare.string("path"),
					user = cloudflare.string("user"),
				)
			},
	)
}

fun parsePairedDevices(value: JsonObject?): List<PairedDevice> =
	value
		?.arrayValue("devices")
		?.mapNotNull { element ->
			val row = element as? JsonObject ?: return@mapNotNull null
			PairedDevice(
				id = row.int("id") ?: return@mapNotNull null,
				label = row.string("label") ?: "Android phone",
				user = row.string("user").orEmpty(),
				pubkey = row.string("pubkey").orEmpty(),
				createdAt = row.long("createdAt", "created_at") ?: 0,
				lastSeen = row.long("lastSeen", "last_seen"),
				revoked = row.bool("revoked") ?: false,
			)
		}
		.orEmpty()

@Composable
fun ConnectScreen(
	repository: ClaraRepository,
	onRepair: () -> Unit = {},
	notificationPermissionGranted: (() -> Boolean)? = null,
	requestNotificationPermission: (((Boolean) -> Unit) -> Unit)? = null,
	saveBackgroundPreference: (Context, Boolean) -> Boolean = DataSyncService::setKeepLiveInBackground,
	onUnpair: (Context) -> Boolean,
) {
	val context = LocalContext.current
	val actionScope = rememberCoroutineScope()
	val connection by repository.connection.collectAsState()
	var refresh by remember { mutableIntStateOf(0) }
	var loading by remember { mutableStateOf(true) }
	var error by remember { mutableStateOf<String?>(null) }
	var status by remember { mutableStateOf<ConnectStatus?>(null) }
	var devices by remember { mutableStateOf<List<PairedDevice>>(emptyList()) }
	var revoke by remember { mutableStateOf<PairedDevice?>(null) }
	var revokeAll by remember { mutableStateOf(false) }
	var disconnect by remember { mutableStateOf(false) }
	var disconnectError by remember { mutableStateOf<String?>(null) }
	var notice by remember { mutableStateOf<String?>(null) }
	var revokeError by remember { mutableStateOf<String?>(null) }
	var keepLive by remember { mutableStateOf(DataSyncService.keepLiveInBackground(context)) }
	var showRevoked by rememberSaveable { mutableStateOf(false) }

	fun applyBackgroundPreference(enabled: Boolean): Boolean {
		if (!saveBackgroundPreference(context, enabled)) {
			notice = "Couldn’t save the background connection setting. Free storage and try again."
			return false
		}
		keepLive = enabled
		notice =
			if (enabled) {
				"Clara will keep a private live connection with a persistent notification"
			} else {
				"Clara will use bounded background catch-up after you leave"
			}
		return true
	}

	fun onNotificationPermission(granted: Boolean) {
		if (granted) applyBackgroundPreference(true) else notice = "Notification permission is required for a persistent live connection"
	}

	val notificationPermission =
		rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission(), ::onNotificationPermission)

	fun changeBackgroundPreference(enabled: Boolean) {
		if (!enabled) {
			applyBackgroundPreference(false)
			return
		}
		val granted =
			notificationPermissionGranted?.invoke()
				?: (ContextCompat.checkSelfPermission(context, Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED)
		if (granted) {
			applyBackgroundPreference(true)
		} else {
			requestNotificationPermission?.invoke(::onNotificationPermission)
				?: notificationPermission.launch(Manifest.permission.POST_NOTIFICATIONS)
		}
	}

	LaunchedEffect(refresh) {
		loading = true
		error = null
		val statusResult = repository.read("connect.status")
		val devicesResult = repository.read("connect.devices")
		status = parseConnectStatus(statusResult.getOrNull() as? JsonObject)
		devices = parsePairedDevices(devicesResult.getOrNull() as? JsonObject)
		error = listOf(statusResult, devicesResult).firstOrNull { it.isFailure }?.exceptionOrNull()?.message
		loading = false
	}
	val activeDevices = devices.filterNot(PairedDevice::revoked)
	val revokedDevices = devices.filter(PairedDevice::revoked)

	LazyColumn(
		modifier = Modifier.fillMaxSize().padding(horizontal = 12.dp),
		verticalArrangement = Arrangement.spacedBy(4.dp),
	) {
		item {
			Row(
				Modifier.fillMaxWidth(),
				verticalAlignment = Alignment.CenterVertically,
			) {
				Text("Clara connection", style = MaterialTheme.typography.titleMedium, modifier = Modifier.weight(1f))
				TextButton(onClick = { refresh += 1 }, enabled = !loading) { Text(if (loading) "Reading…" else "Refresh") }
			}
		}
		error?.let { item { Text("Live connection details are unavailable: $it", color = MaterialTheme.colorScheme.error) } }
		notice?.let { item { Text(it, color = MaterialTheme.colorScheme.primary) } }
		if (!connection.connected && status != null) {
			item { Text("Offline — showing the last known Clara configuration", color = MaterialTheme.colorScheme.tertiary) }
		}
		item {
			QuietCard {
				Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
					Row(horizontalArrangement = Arrangement.spacedBy(10.dp), verticalAlignment = Alignment.CenterVertically) {
						Icon(Icons.Outlined.Lock, contentDescription = null, tint = MaterialTheme.colorScheme.primary)
						Text(
							when {
								connection.connected && status?.enabled == true -> "Clara Pipe is running"
								status != null -> "Cached Clara Pipe configuration"
								else -> "Clara Pipe status unavailable"
							},
							style = MaterialTheme.typography.titleMedium,
						)
					}
					ConnectionFact("Port", status?.port?.toString() ?: "—")
					ConnectionFact("Transport", status?.rungs?.singleOrNull()?.uppercase() ?: "—")
					ConnectionFact("Endpoint", status?.cloudflare?.let { "${it.host ?: "—"}${it.path ?: ""}" } ?: "—")
					ConnectionFact("Access user", status?.cloudflare?.user ?: "—")
				}
			}
		}
		item {
			Row(verticalAlignment = Alignment.CenterVertically, modifier = Modifier.fillMaxWidth()) {
				Text("Paired devices", style = MaterialTheme.typography.titleMedium, modifier = Modifier.weight(1f))
				Text("${activeDevices.size}", style = MaterialTheme.typography.labelMedium)
			}
		}
		if (activeDevices.isEmpty()) {
			item { Text("No active paired devices.", color = MaterialTheme.colorScheme.onSurfaceVariant) }
		} else {
			items(activeDevices, key = { it.id }) { device ->
				DeviceRow(device, onRevoke = { revokeError = null; revoke = device })
			}
		}
		if (activeDevices.isNotEmpty()) {
			item {
				Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.End) {
					TextButton(onClick = { revokeError = null; revokeAll = true }) { Text("Revoke every device", color = MaterialTheme.colorScheme.error) }
				}
			}
		}
		if (revokedDevices.isNotEmpty()) {
			item {
				TextButton(onClick = { showRevoked = !showRevoked }) {
					Text(if (showRevoked) "Hide revoked (${revokedDevices.size})" else "Revoked (${revokedDevices.size})")
				}
			}
			if (showRevoked) {
				items(revokedDevices, key = { "revoked:${it.id}" }) { device -> DeviceRow(device) }
			}
		}
		item {
			QuietCard {
				Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
					Text("This phone", style = MaterialTheme.typography.titleMedium)
					Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
						Column(Modifier.weight(1f)) {
							Text("Stay connected after leaving Clara", style = MaterialTheme.typography.titleMedium)
							Text(
								"Uses a persistent Android notification for realtime chat.",
								style = MaterialTheme.typography.bodyMedium,
								color = MaterialTheme.colorScheme.onSurfaceVariant,
							)
						}
						Switch(
							checked = keepLive,
							onCheckedChange = ::changeBackgroundPreference,
							modifier = Modifier.semantics { contentDescription = "Stay connected in background" },
						)
					}
					Text(
						"Scan a fresh code from this Clara box to restore access. Your offline data and drafts stay on this phone.",
						style = MaterialTheme.typography.bodyMedium,
						color = MaterialTheme.colorScheme.onSurfaceVariant,
					)
					Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.End) {
						TextButton(onClick = { disconnect = true }) {
							Text("Disconnect this phone", color = MaterialTheme.colorScheme.error)
						}
						Button(onClick = onRepair) { Text("Re-pair") }
					}
				}
			}
		}
		item { androidx.compose.foundation.layout.Spacer(Modifier.padding(bottom = 12.dp)) }
	}

	revoke?.let { device ->
		AlertDialog(
			onDismissRequest = { revokeError = null; revoke = null },
			title = { Text("Revoke ${device.label}?") },
			text = {
				Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
					Text("That device will need to pair again. This change is queued safely if the phone loses its route.")
					revokeError?.let { Text(it, color = MaterialTheme.colorScheme.error) }
				}
			},
			confirmButton = {
				TextButton(onClick = { actionScope.launch {
					val result = repository.mutate("device.revoke", buildJsonObject { put("id", device.id) })
					if (result.isSuccess) {
						devices = devices.map { if (it.id == device.id) it.copy(revoked = true) else it }
						notice = "Revocation queued"
						revokeError = null
						revoke = null
					} else {
						revokeError = "Could not queue the revocation"
					}
				} }) { Text("Revoke", color = MaterialTheme.colorScheme.error) }
			},
			dismissButton = { TextButton(onClick = { revokeError = null; revoke = null }) { Text("Cancel") } },
		)
	}
	if (revokeAll) {
		AlertDialog(
			onDismissRequest = { revokeError = null; revokeAll = false },
			title = { Text("Revoke every paired device?") },
			text = {
				Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
					Text("Every phone will need to pair with Clara again.")
					revokeError?.let { Text(it, color = MaterialTheme.colorScheme.error) }
				}
			},
			confirmButton = {
				TextButton(onClick = { actionScope.launch {
					if (repository.mutate("device.revokeAll").isSuccess) {
						devices = devices.map { it.copy(revoked = true) }
						notice = "All revocations queued"
						revokeError = null
						revokeAll = false
					} else {
						revokeError = "Could not queue all revocations"
					}
				} }) { Text("Revoke all", color = MaterialTheme.colorScheme.error) }
			},
			dismissButton = { TextButton(onClick = { revokeError = null; revokeAll = false }) { Text("Cancel") } },
		)
	}
	if (disconnect) {
		AlertDialog(
			onDismissRequest = { disconnectError = null; disconnect = false },
			title = { Text("Erase Clara from this phone?") },
			text = {
				Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
					Text("This cannot be undone locally. You can pair again later from Clara's web app.")
					disconnectError?.let { Text(it, color = MaterialTheme.colorScheme.error) }
				}
			},
			confirmButton = {
				Button(onClick = {
					if (onUnpair(context)) {
						disconnectError = null
						disconnect = false
					} else {
						disconnectError = "Couldn’t start secure local cleanup. Free storage and try again."
					}
				}) { Text("Erase and disconnect") }
			},
			dismissButton = { TextButton(onClick = { disconnectError = null; disconnect = false }) { Text("Cancel") } },
		)
	}
}

@Composable
private fun DeviceRow(device: PairedDevice, onRevoke: (() -> Unit)? = null) {
	Column(Modifier.fillMaxWidth()) {
		Row(
			modifier = Modifier.fillMaxWidth().padding(vertical = 6.dp),
			verticalAlignment = Alignment.CenterVertically,
		) {
			Column(Modifier.weight(1f)) {
				Text(
					device.label,
					style = MaterialTheme.typography.bodyLarge,
					textDecoration = if (device.revoked) TextDecoration.LineThrough else TextDecoration.None,
				)
				Text(deviceDetail(device), style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
			}
			onRevoke?.let { revoke ->
				IconButton(onClick = revoke) {
					Icon(Icons.Outlined.DeleteOutline, contentDescription = "Revoke ${device.label}", tint = MaterialTheme.colorScheme.error)
				}
			}
		}
		HorizontalDivider(thickness = 0.5.dp, color = MaterialTheme.colorScheme.outlineVariant.copy(alpha = 0.5f))
	}
}

@Composable
private fun ConnectionFact(label: String, value: String) {
	Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(12.dp)) {
		Text(label, style = MaterialTheme.typography.labelMedium, color = MaterialTheme.colorScheme.onSurfaceVariant, modifier = Modifier.weight(0.38f))
		Text(value, style = MaterialTheme.typography.bodyMedium, modifier = Modifier.weight(0.62f))
	}
}

private fun deviceDetail(device: PairedDevice): String {
	val seen =
		device.lastSeen?.let {
			DateTimeFormatter.ofPattern("d MMM, HH:mm").withZone(ZoneId.systemDefault()).format(Instant.ofEpochMilli(it))
		} ?: "never seen"
	return listOfNotNull(device.user.ifBlank { null }, seen, if (device.revoked) "revoked" else null)
		.joinToString(" · ")
}
