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
import androidx.compose.material.icons.outlined.Devices
import androidx.compose.material.icons.outlined.Lock
import androidx.compose.material.icons.outlined.PhoneAndroid
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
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
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter

data class ConnectStatus(
	val enabled: Boolean,
	val port: Int?,
	val rungs: List<String>,
	val onion: String?,
)

data class PairedDevice(
	val id: Int,
	val label: String,
	val user: String,
	val pubkey: String,
	val createdAt: Long,
	val lastSeen: Long?,
	val revoked: Boolean,
	val hasPushToken: Boolean,
)

fun parseConnectStatus(value: JsonObject?): ConnectStatus? {
	value ?: return null
	return ConnectStatus(
		enabled = value.bool("enabled") ?: false,
		port = value.int("port"),
		rungs = value.arrayValue("rungs")?.mapNotNull { (it as? kotlinx.serialization.json.JsonPrimitive)?.content }.orEmpty(),
		onion = value.string("onion"),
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
				hasPushToken = row.bool("hasFcmToken", "has_fcm_token") ?: false,
			)
		}
		.orEmpty()

@Composable
fun ConnectScreen(
	repository: ClaraRepository,
	onRepair: () -> Unit = {},
	notificationPermissionGranted: (() -> Boolean)? = null,
	requestNotificationPermission: (((Boolean) -> Unit) -> Unit)? = null,
	onUnpair: (Context) -> Unit,
) {
	val context = LocalContext.current
	var refresh by remember { mutableIntStateOf(0) }
	var loading by remember { mutableStateOf(true) }
	var error by remember { mutableStateOf<String?>(null) }
	var status by remember { mutableStateOf<ConnectStatus?>(null) }
	var devices by remember { mutableStateOf<List<PairedDevice>>(emptyList()) }
	var revoke by remember { mutableStateOf<PairedDevice?>(null) }
	var revokeAll by remember { mutableStateOf(false) }
	var disconnect by remember { mutableStateOf(false) }
	var notice by remember { mutableStateOf<String?>(null) }
	var keepLive by remember { mutableStateOf(DataSyncService.keepLiveInBackground(context)) }

	fun applyBackgroundPreference(enabled: Boolean) {
		keepLive = enabled
		DataSyncService.setKeepLiveInBackground(context, enabled)
		notice =
			if (enabled) {
				"Clara will keep a private live connection with a persistent notification"
			} else {
				"Clara will use bounded background catch-up after you leave"
			}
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

	LazyColumn(
		modifier = Modifier.fillMaxSize().padding(horizontal = 16.dp),
		verticalArrangement = Arrangement.spacedBy(10.dp),
	) {
		item {
			Row(
				Modifier.fillMaxWidth().padding(top = 12.dp),
				verticalAlignment = Alignment.CenterVertically,
			) {
				Column(Modifier.weight(1f)) {
					Text("Private connection", style = MaterialTheme.typography.headlineSmall)
					Text(
						"The app reaches Clara only through its Tor onion service and verifies the box identity.",
						style = MaterialTheme.typography.bodyMedium,
						color = MaterialTheme.colorScheme.onSurfaceVariant,
					)
				}
				TextButton(onClick = { refresh += 1 }, enabled = !loading) { Text(if (loading) "Reading…" else "Refresh") }
			}
		}
		error?.let { item { Text("Live connection details are unavailable: $it", color = MaterialTheme.colorScheme.error) } }
		notice?.let { item { Text(it, color = MaterialTheme.colorScheme.primary) } }
		item {
			QuietCard {
				Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
					Row(horizontalArrangement = Arrangement.spacedBy(10.dp), verticalAlignment = Alignment.CenterVertically) {
						Icon(Icons.Outlined.Lock, contentDescription = null, tint = MaterialTheme.colorScheme.primary)
						Text(if (status?.enabled == true) "Clara Pipe is running" else "Clara Pipe status unavailable", style = MaterialTheme.typography.titleMedium)
					}
					ConnectionFact("Port", status?.port?.toString() ?: "—")
					ConnectionFact("Transport", status?.rungs?.singleOrNull()?.uppercase() ?: "—")
					ConnectionFact("Private address", status?.onion ?: "Not published")
				}
			}
		}
		item {
			Row(verticalAlignment = Alignment.CenterVertically, modifier = Modifier.fillMaxWidth().padding(top = 8.dp)) {
				Icon(Icons.Outlined.Devices, contentDescription = null)
				Text("Paired devices", style = MaterialTheme.typography.titleLarge, modifier = Modifier.padding(start = 8.dp).weight(1f))
				Text("${devices.size}", style = MaterialTheme.typography.labelMedium)
			}
		}
		if (devices.isEmpty()) {
			item { Text("No device records are available while offline.", color = MaterialTheme.colorScheme.onSurfaceVariant) }
		} else {
			items(devices, key = { it.id }) { device ->
				QuietCard {
					Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp)) {
						Icon(Icons.Outlined.PhoneAndroid, contentDescription = null, tint = MaterialTheme.colorScheme.primary)
						Column(Modifier.weight(1f)) {
							Text(
								device.label,
								style = MaterialTheme.typography.titleMedium,
								textDecoration = if (device.revoked) TextDecoration.LineThrough else TextDecoration.None,
							)
							Text(deviceDetail(device), style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
						}
						IconButton(onClick = { revoke = device }, enabled = !device.revoked) {
							Icon(Icons.Outlined.DeleteOutline, contentDescription = "Revoke ${device.label}", tint = MaterialTheme.colorScheme.error)
						}
					}
				}
			}
		}
		if (devices.any { !it.revoked }) {
			item {
				OutlinedButton(onClick = { revokeAll = true }, modifier = Modifier.fillMaxWidth()) { Text("Revoke every device") }
			}
		}
		item {
			QuietCard {
				Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
					Text("This phone", style = MaterialTheme.typography.titleLarge)
					Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
						Column(Modifier.weight(1f)) {
							Text("Stay connected after leaving Clara", style = MaterialTheme.typography.titleMedium)
							Text(
								"Uses a persistent Android notification for realtime chat through Tor.",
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
						"Scan a fresh code from this Clara box to restore access or refresh its onion address. Your offline data and drafts stay on this phone.",
						style = MaterialTheme.typography.bodyMedium,
						color = MaterialTheme.colorScheme.onSurfaceVariant,
					)
					Button(onClick = onRepair, modifier = Modifier.fillMaxWidth()) { Text("Re-pair this phone") }
					Text(
						"Disconnecting erases this phone's identity, offline mirror, drafts, cache, and queued changes. The box keeps its own data.",
						style = MaterialTheme.typography.bodyMedium,
						color = MaterialTheme.colorScheme.onSurfaceVariant,
					)
					OutlinedButton(onClick = { disconnect = true }, modifier = Modifier.fillMaxWidth()) {
						Text("Disconnect and erase this app", color = MaterialTheme.colorScheme.error)
					}
				}
			}
		}
		item { androidx.compose.foundation.layout.Spacer(Modifier.padding(bottom = 12.dp)) }
	}

	revoke?.let { device ->
		AlertDialog(
			onDismissRequest = { revoke = null },
			title = { Text("Revoke ${device.label}?") },
			text = { Text("That device will need to pair again. This change is queued safely if the phone loses its route.") },
			confirmButton = {
				TextButton(onClick = {
					val result = repository.mutate("device.revoke", buildJsonObject { put("id", device.id) })
					if (result.isSuccess) {
						devices = devices.map { if (it.id == device.id) it.copy(revoked = true) else it }
						notice = "Revocation queued"
					}
					revoke = null
				}) { Text("Revoke", color = MaterialTheme.colorScheme.error) }
			},
			dismissButton = { TextButton(onClick = { revoke = null }) { Text("Cancel") } },
		)
	}
	if (revokeAll) {
		AlertDialog(
			onDismissRequest = { revokeAll = false },
			title = { Text("Revoke every paired device?") },
			text = { Text("Every phone will need to pair with Clara again.") },
			confirmButton = {
				TextButton(onClick = {
					if (repository.mutate("device.revokeAll").isSuccess) {
						devices = devices.map { it.copy(revoked = true) }
						notice = "All revocations queued"
					}
					revokeAll = false
				}) { Text("Revoke all", color = MaterialTheme.colorScheme.error) }
			},
			dismissButton = { TextButton(onClick = { revokeAll = false }) { Text("Cancel") } },
		)
	}
	if (disconnect) {
		AlertDialog(
			onDismissRequest = { disconnect = false },
			title = { Text("Erase Clara from this phone?") },
			text = { Text("This cannot be undone locally. You can pair again later from Clara's web app.") },
			confirmButton = {
				Button(onClick = { disconnect = false; onUnpair(context) }) { Text("Erase and disconnect") }
			},
			dismissButton = { TextButton(onClick = { disconnect = false }) { Text("Cancel") } },
		)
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
	return listOfNotNull(device.user.ifBlank { null }, seen, if (device.hasPushToken) "push ready" else null, if (device.revoked) "revoked" else null)
		.joinToString(" · ")
}
