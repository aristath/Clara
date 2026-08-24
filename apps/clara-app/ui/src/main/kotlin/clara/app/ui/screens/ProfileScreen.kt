package clara.app.ui.screens

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.History
import androidx.compose.material.icons.outlined.Save
import androidx.compose.material3.Button
import androidx.compose.material3.FilterChip
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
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
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.unit.dp
import clara.app.system.data.ClaraRepository
import clara.app.ui.components.QuietCard
import clara.app.ui.model.arrayValue
import clara.app.ui.model.bool
import clara.app.ui.model.long
import clara.app.ui.model.string
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter

data class ProfileDetails(
	val id: String,
	val label: String,
	val pinConfigured: Boolean,
)

data class ProfileDraft(
	val label: String,
	val pin: String,
	val pinConfirmation: String,
) {
	fun validationError(): String? =
		when {
			label.isBlank() -> "A display name is required"
			pin.isNotEmpty() && !pin.matches(Regex("^[0-9]{4}$")) -> "The PIN must contain exactly four digits"
			pin != pinConfirmation -> "The PINs do not match"
			else -> null
		}
}

data class IdentityDocument(
	val soul: String,
	val user: String,
)

data class IdentityVersionRow(
	val version: Int,
	val content: String,
	val updatedAt: Long,
)

fun parseProfileDetails(value: JsonObject?): ProfileDetails? {
	value ?: return null
	return ProfileDetails(
		id = value.string("id") ?: return null,
		label = value.string("label") ?: return null,
		pinConfigured = value.bool("pinConfigured", "pin_configured") ?: false,
	)
}

fun parseIdentityDocument(value: JsonObject?): IdentityDocument? {
	value ?: return null
	return IdentityDocument(value.string("soul").orEmpty(), value.string("user").orEmpty())
}

fun parseIdentityVersions(value: JsonObject?): List<IdentityVersionRow> =
	value
		?.arrayValue("versions")
		?.mapNotNull { element ->
			val row = element as? JsonObject ?: return@mapNotNull null
			IdentityVersionRow(
				version = row.string("version")?.toIntOrNull() ?: return@mapNotNull null,
				content = row.string("content").orEmpty(),
				updatedAt = row.long("updatedAt", "updated_at") ?: 0,
			)
		}
		.orEmpty()

@Composable
fun ProfileScreen(repository: ClaraRepository) {
	var reload by remember { mutableIntStateOf(0) }
	var loading by remember { mutableStateOf(true) }
	var error by remember { mutableStateOf<String?>(null) }
	var profile by remember { mutableStateOf<ProfileDetails?>(null) }
	var label by remember { mutableStateOf("") }
	var pin by remember { mutableStateOf("") }
	var pinConfirmation by remember { mutableStateOf("") }
	var soul by remember { mutableStateOf("") }
	var user by remember { mutableStateOf("") }
	var soulVersions by remember { mutableStateOf<List<IdentityVersionRow>>(emptyList()) }
	var userVersions by remember { mutableStateOf<List<IdentityVersionRow>>(emptyList()) }
	var versionTarget by remember { mutableStateOf("soul") }
	var accountMessage by remember { mutableStateOf<String?>(null) }
	var identityMessage by remember { mutableStateOf<String?>(null) }

	LaunchedEffect(reload) {
		loading = true
		error = null
		val profileResult = repository.read("profile.get")
		val identityResult = repository.read("identity.get")
		val soulVersionsResult = repository.read("identity.versions", buildJsonObject { put("target", "soul") })
		val userVersionsResult = repository.read("identity.versions", buildJsonObject { put("target", "user") })
		profile = parseProfileDetails(profileResult.getOrNull() as? JsonObject)
		profile?.let { label = it.label }
		parseIdentityDocument(identityResult.getOrNull() as? JsonObject)?.let {
			soul = it.soul
			user = it.user
		}
		soulVersions = parseIdentityVersions(soulVersionsResult.getOrNull() as? JsonObject)
		userVersions = parseIdentityVersions(userVersionsResult.getOrNull() as? JsonObject)
		error =
			listOf(profileResult, identityResult, soulVersionsResult, userVersionsResult)
				.firstOrNull { it.isFailure }
				?.exceptionOrNull()
				?.message
		loading = false
	}

	val draft = ProfileDraft(label, pin, pinConfirmation)
	val profileError = draft.validationError()
	val versions = if (versionTarget == "soul") soulVersions else userVersions
	LazyColumn(
		modifier = Modifier.fillMaxSize().padding(horizontal = 16.dp),
		verticalArrangement = Arrangement.spacedBy(12.dp),
	) {
		item {
			Row(
				Modifier.fillMaxWidth().padding(top = 12.dp),
				verticalAlignment = Alignment.CenterVertically,
			) {
				Column(Modifier.weight(1f)) {
					Text("You and Clara", style = MaterialTheme.typography.headlineSmall)
					Text(
						profile?.id ?: "Paired profile",
						style = MaterialTheme.typography.labelSmall,
						color = MaterialTheme.colorScheme.onSurfaceVariant,
					)
				}
				TextButton(onClick = { reload += 1 }, enabled = !loading) { Text(if (loading) "Reading…" else "Refresh") }
			}
		}
		error?.let { message ->
			item { Text("Live profile data is unavailable: $message", color = MaterialTheme.colorScheme.error) }
		}
		item {
			QuietCard {
				Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
					Text("Account", style = MaterialTheme.typography.titleLarge)
					Text(
						if (profile?.pinConfigured == true) "A personal PIN is configured" else "The default PIN is still in use",
						style = MaterialTheme.typography.bodyMedium,
						color = MaterialTheme.colorScheme.onSurfaceVariant,
					)
					OutlinedTextField(
						value = label,
						onValueChange = { label = it; accountMessage = null },
						label = { Text("Display name") },
						modifier = Modifier.fillMaxWidth(),
					)
					OutlinedTextField(
						value = pin,
						onValueChange = { pin = it.filter(Char::isDigit).take(4); accountMessage = null },
						label = { Text("New PIN (optional)") },
						keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.NumberPassword),
						visualTransformation = PasswordVisualTransformation(),
						modifier = Modifier.fillMaxWidth(),
					)
					OutlinedTextField(
						value = pinConfirmation,
						onValueChange = { pinConfirmation = it.filter(Char::isDigit).take(4); accountMessage = null },
						label = { Text("Confirm new PIN") },
						keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.NumberPassword),
						visualTransformation = PasswordVisualTransformation(),
						modifier = Modifier.fillMaxWidth(),
					)
					(profileError ?: accountMessage)?.let { message ->
						Text(
							message,
							style = MaterialTheme.typography.bodyMedium,
							color = if (profileError != null) MaterialTheme.colorScheme.error else MaterialTheme.colorScheme.primary,
						)
					}
					Button(
						onClick = {
							val payload =
								buildJsonObject {
									put("label", label.trim())
									if (pin.isNotEmpty()) put("pin", pin)
								}
							accountMessage =
								if (repository.mutate("profile.update", payload).isSuccess) {
									profile = profile?.copy(label = label.trim(), pinConfigured = profile?.pinConfigured == true || pin.isNotEmpty())
									pin = ""
									pinConfirmation = ""
									"Saved for sync"
								} else {
									"Could not queue the profile update"
								}
						},
						enabled = profileError == null && label.isNotBlank(),
						modifier = Modifier.fillMaxWidth(),
					) {
						Icon(Icons.Outlined.Save, contentDescription = null)
						Text("Save account", modifier = Modifier.padding(start = 8.dp))
					}
				}
			}
		}
		item {
			QuietCard {
				Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
					Text("Identity", style = MaterialTheme.typography.titleLarge)
					Text(
						"These documents shape how Clara behaves and how Clara understands you.",
						style = MaterialTheme.typography.bodyMedium,
						color = MaterialTheme.colorScheme.onSurfaceVariant,
					)
					OutlinedTextField(
						value = soul,
						onValueChange = { soul = it; identityMessage = null },
						label = { Text("Clara's identity") },
						minLines = 6,
						modifier = Modifier.fillMaxWidth(),
					)
					OutlinedTextField(
						value = user,
						onValueChange = { user = it; identityMessage = null },
						label = { Text("About you") },
						minLines = 6,
						modifier = Modifier.fillMaxWidth(),
					)
					identityMessage?.let { Text(it, color = MaterialTheme.colorScheme.primary) }
					Button(
						onClick = {
							identityMessage =
								if (
									repository
										.mutate("identity.update", buildJsonObject { put("soul", soul); put("user", user) })
										.isSuccess
								) {
									"Saved for sync"
								} else {
									"Could not queue the identity update"
								}
						},
						modifier = Modifier.fillMaxWidth(),
					) { Text("Save identity") }
				}
			}
		}
		item {
			HorizontalDivider()
			Row(
				Modifier.fillMaxWidth().padding(top = 4.dp),
				verticalAlignment = Alignment.CenterVertically,
				horizontalArrangement = Arrangement.spacedBy(8.dp),
			) {
				Icon(Icons.Outlined.History, contentDescription = null)
				Text("Version history", style = MaterialTheme.typography.titleLarge, modifier = Modifier.weight(1f))
				FilterChip(versionTarget == "soul", { versionTarget = "soul" }, label = { Text("Clara") })
				FilterChip(versionTarget == "user", { versionTarget = "user" }, label = { Text("You") })
			}
		}
		if (versions.isEmpty()) {
			item { Text("No saved versions are available yet.", color = MaterialTheme.colorScheme.onSurfaceVariant) }
		} else {
			items(versions, key = { "${versionTarget}:${it.version}" }) { version ->
				QuietCard {
					Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
						Row(verticalAlignment = Alignment.CenterVertically) {
							Text("Version ${version.version}", style = MaterialTheme.typography.titleMedium, modifier = Modifier.weight(1f))
							TextButton(
								onClick = {
									val result =
										repository.mutate(
											"identity.restore",
											buildJsonObject { put("target", versionTarget); put("version", version.version) },
										)
									if (result.isSuccess) {
										if (versionTarget == "soul") soul = version.content else user = version.content
										identityMessage = "Version ${version.version} queued for restore"
									}
								},
							) { Text("Restore") }
						}
						Text(formatVersionTime(version.updatedAt), style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
						Text(version.content.take(240).ifBlank { "Empty document" }, style = MaterialTheme.typography.bodyMedium, maxLines = 5)
					}
				}
			}
		}
		item { androidx.compose.foundation.layout.Spacer(Modifier.padding(bottom = 12.dp)) }
	}
}

private fun formatVersionTime(timestamp: Long): String {
	if (timestamp <= 0) return "Unknown time"
	return DateTimeFormatter.ofPattern("d MMM yyyy, HH:mm").withZone(ZoneId.systemDefault()).format(Instant.ofEpochMilli(timestamp))
}
