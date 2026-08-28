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
import androidx.compose.material3.Button
import androidx.compose.material3.HorizontalDivider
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
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.unit.dp
import clara.app.system.data.ClaraRepository
import clara.app.system.sync.LOCAL_IDENTITY_CONTENT
import clara.app.ui.components.QuietCard
import clara.app.ui.components.QuietTab
import clara.app.ui.model.arrayValue
import clara.app.ui.model.bool
import clara.app.ui.model.long
import clara.app.ui.model.string
import kotlinx.serialization.json.Json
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

internal data class ProfileTextDraft(
	val label: String? = null,
	val soul: String? = null,
	val user: String? = null,
)

internal data class ProfilePinDraft(
	val pin: String,
	val confirmation: String,
)

private const val PROFILE_TEXT_DRAFT_KEY = "profile:text"
private const val PROFILE_PIN_DRAFT_KEY = "profile:pin"

private data class ProfileDraftPersistence(
	val text: ProfileTextDraft?,
	val updates: Map<String, String?>,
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
	var restoredDraft by remember(repository) {
		mutableStateOf(
			parseStoredProfileTextDraft(
				repository.loadSensitiveDraft(PROFILE_TEXT_DRAFT_KEY) ?: repository.loadDraft(PROFILE_TEXT_DRAFT_KEY),
			),
		)
	}
	val restoredPinDraft = remember(repository) { parseStoredProfilePinDraft(repository.loadSensitiveDraft(PROFILE_PIN_DRAFT_KEY)) }
	var reload by remember { mutableIntStateOf(0) }
	var loading by remember { mutableStateOf(true) }
	var error by remember { mutableStateOf<String?>(null) }
	var profile by remember { mutableStateOf<ProfileDetails?>(null) }
	var label by remember { mutableStateOf("") }
	var savedLabel by remember { mutableStateOf("") }
	var pin by remember(repository) { mutableStateOf(restoredPinDraft?.pin.orEmpty()) }
	var pinConfirmation by remember(repository) { mutableStateOf(restoredPinDraft?.confirmation.orEmpty()) }
	var soul by remember { mutableStateOf("") }
	var user by remember { mutableStateOf("") }
	var savedSoul by remember { mutableStateOf("") }
	var savedUser by remember { mutableStateOf("") }
	var soulVersions by remember { mutableStateOf<List<IdentityVersionRow>>(emptyList()) }
	var userVersions by remember { mutableStateOf<List<IdentityVersionRow>>(emptyList()) }
	var versionTarget by remember { mutableStateOf("soul") }
	var accountMessage by remember { mutableStateOf<String?>(null) }
	var accountMessageIsError by remember { mutableStateOf(false) }
	var identityMessage by remember { mutableStateOf<String?>(null) }
	var identityMessageIsError by remember { mutableStateOf(false) }

	fun profileDraftPersistence(
		nextLabel: String = label,
		nextSoul: String = soul,
		nextUser: String = user,
		nextPin: String = pin,
		nextPinConfirmation: String = pinConfirmation,
		baselineLabel: String = savedLabel,
		baselineSoul: String = savedSoul,
		baselineUser: String = savedUser,
	): ProfileDraftPersistence {
		val draft =
			ProfileTextDraft(
				label = nextLabel.takeIf { it != baselineLabel },
				soul = nextSoul.takeIf { it != baselineSoul },
				user = nextUser.takeIf { it != baselineUser },
			).takeUnless { it.label == null && it.soul == null && it.user == null }
		val pinDraft = ProfilePinDraft(nextPin, nextPinConfirmation).takeUnless { it.pin.isEmpty() && it.confirmation.isEmpty() }
		return ProfileDraftPersistence(
			text = draft,
			updates =
				mapOf(
					PROFILE_TEXT_DRAFT_KEY to draft?.let(::storedProfileTextDraft),
					PROFILE_PIN_DRAFT_KEY to pinDraft?.let(::storedProfilePinDraft),
				),
		)
	}

	fun acceptDraftPersistence(persistence: ProfileDraftPersistence) {
		restoredDraft = persistence.text
		// The encrypted row is authoritative; this only retires a pre-migration plaintext draft.
		runCatching { repository.saveDraft(PROFILE_TEXT_DRAFT_KEY, null) }
	}

	fun persistDrafts(
		nextLabel: String = label,
		nextSoul: String = soul,
		nextUser: String = user,
		nextPin: String = pin,
		nextPinConfirmation: String = pinConfirmation,
	): Boolean {
		val persistence = profileDraftPersistence(nextLabel, nextSoul, nextUser, nextPin, nextPinConfirmation)
		return repository.replaceSensitiveDrafts(persistence.updates).fold(
			onSuccess = {
				acceptDraftPersistence(persistence)
				true
			},
			onFailure = { false },
		)
	}

	fun queueProfileMutation(
		op: String,
		payload: JsonObject,
		persistence: ProfileDraftPersistence,
	): Result<Unit> {
		val result = repository.mutateWithSensitiveDraftUpdates(op, payload, persistence.updates)
		if (result.isSuccess) acceptDraftPersistence(persistence)
		return result
	}

	LaunchedEffect(reload) {
		loading = true
		error = null
		val profileResult = repository.read("profile.get")
		val identityResult = repository.read("identity.get")
		val soulVersionsResult = repository.read("identity.versions", buildJsonObject { put("target", "soul") })
		val userVersionsResult = repository.read("identity.versions", buildJsonObject { put("target", "user") })
		profile = parseProfileDetails(profileResult.getOrNull() as? JsonObject)
		profile?.let {
			savedLabel = it.label
			label = restoredDraft?.label ?: it.label
		}
		parseIdentityDocument(identityResult.getOrNull() as? JsonObject)?.let {
			savedSoul = it.soul
			savedUser = it.user
			soul = restoredDraft?.soul ?: it.soul
			user = restoredDraft?.user ?: it.user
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
		modifier = Modifier.fillMaxSize().padding(horizontal = 12.dp),
		verticalArrangement = Arrangement.spacedBy(4.dp),
	) {
		item {
			Row(
				Modifier.fillMaxWidth(),
				verticalAlignment = Alignment.CenterVertically,
			) {
				Text(
					profile?.id ?: "Paired profile",
					style = MaterialTheme.typography.labelSmall,
					color = MaterialTheme.colorScheme.onSurfaceVariant,
					modifier = Modifier.weight(1f),
				)
				TextButton(onClick = { reload += 1 }, enabled = !loading) { Text(if (loading) "Reading…" else "Refresh") }
			}
		}
		error?.let { message ->
			item { Text("Live profile data is unavailable: $message", color = MaterialTheme.colorScheme.error) }
		}
		item {
			QuietCard {
				Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
					Text("Account", style = MaterialTheme.typography.titleMedium)
					Text(
						if (profile?.pinConfigured == true) "A personal PIN is configured" else "The default PIN is still in use",
						style = MaterialTheme.typography.bodyMedium,
						color = MaterialTheme.colorScheme.onSurfaceVariant,
					)
					OutlinedTextField(
						value = label,
						onValueChange = { next ->
							if (persistDrafts(nextLabel = next)) {
								label = next
								accountMessage = null
								accountMessageIsError = false
							} else {
								accountMessage = "Couldn’t save this profile draft securely on the phone. Free storage and try again."
								accountMessageIsError = true
							}
						},
						label = { Text("Display name") },
						singleLine = true,
						modifier = Modifier.fillMaxWidth().testTag("profile-label"),
					)
					OutlinedTextField(
						value = pin,
						onValueChange = {
							val value = it.filter(Char::isDigit).take(4)
							if (persistDrafts(nextPin = value)) {
								pin = value
								accountMessage = null
								accountMessageIsError = false
							} else {
								accountMessage = "Couldn’t save this profile draft securely on the phone. Free storage and try again."
								accountMessageIsError = true
							}
						},
						label = { Text("New PIN (optional)") },
						keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.NumberPassword),
						visualTransformation = PasswordVisualTransformation(),
						singleLine = true,
						modifier = Modifier.fillMaxWidth().testTag("profile-pin"),
					)
					OutlinedTextField(
						value = pinConfirmation,
						onValueChange = {
							val value = it.filter(Char::isDigit).take(4)
							if (persistDrafts(nextPinConfirmation = value)) {
								pinConfirmation = value
								accountMessage = null
								accountMessageIsError = false
							} else {
								accountMessage = "Couldn’t save this profile draft securely on the phone. Free storage and try again."
								accountMessageIsError = true
							}
						},
						label = { Text("Confirm new PIN") },
						keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.NumberPassword),
						visualTransformation = PasswordVisualTransformation(),
						singleLine = true,
						modifier = Modifier.fillMaxWidth().testTag("profile-pin-confirmation"),
					)
					(profileError ?: accountMessage)?.let { message ->
						Text(
							message,
							style = MaterialTheme.typography.bodyMedium,
							color = if (profileError != null || accountMessageIsError) MaterialTheme.colorScheme.error else MaterialTheme.colorScheme.primary,
						)
					}
					Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.End) {
						Button(
							onClick = {
								val payload =
									buildJsonObject {
										put("label", label.trim())
										if (pin.isNotEmpty()) put("pin", pin)
									}
								val savedLabelValue = label.trim()
								val persistence =
									profileDraftPersistence(
										nextLabel = savedLabelValue,
										nextPin = "",
										nextPinConfirmation = "",
										baselineLabel = savedLabelValue,
									)
								val queued = queueProfileMutation("profile.update", payload, persistence).isSuccess
								accountMessageIsError = !queued
								accountMessage =
									if (queued) {
										label = savedLabelValue
										savedLabel = label
										profile =
											profile?.copy(
												label = label,
												pinConfigured = profile?.pinConfigured == true || pin.isNotEmpty(),
											)
										pin = ""
										pinConfirmation = ""
										"Saved for sync"
									} else {
										"Could not queue the profile update"
									}
							},
							enabled = profileError == null && label.isNotBlank(),
						) { Text("Save account") }
					}
				}
			}
		}
		item {
			QuietCard {
				Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
					Text("Identity", style = MaterialTheme.typography.titleMedium)
					Text(
						"These documents shape how Clara behaves and how Clara understands you.",
						style = MaterialTheme.typography.bodyMedium,
						color = MaterialTheme.colorScheme.onSurfaceVariant,
					)
					OutlinedTextField(
						value = soul,
						onValueChange = { next ->
							if (persistDrafts(nextSoul = next)) {
								soul = next
								identityMessage = null
								identityMessageIsError = false
							} else {
								identityMessage = "Couldn’t save this identity draft securely on the phone. Free storage and try again."
								identityMessageIsError = true
							}
						},
						label = { Text("Clara's identity") },
						minLines = 6,
						modifier = Modifier.fillMaxWidth().testTag("profile-soul"),
					)
					OutlinedTextField(
						value = user,
						onValueChange = { next ->
							if (persistDrafts(nextUser = next)) {
								user = next
								identityMessage = null
								identityMessageIsError = false
							} else {
								identityMessage = "Couldn’t save this identity draft securely on the phone. Free storage and try again."
								identityMessageIsError = true
							}
						},
						label = { Text("About you") },
						minLines = 6,
						modifier = Modifier.fillMaxWidth().testTag("profile-user"),
					)
					identityMessage?.let {
						Text(it, color = if (identityMessageIsError) MaterialTheme.colorScheme.error else MaterialTheme.colorScheme.primary)
					}
					Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.End) {
						Button(
							onClick = {
								val persistence = profileDraftPersistence(baselineSoul = soul, baselineUser = user)
								val queued =
									queueProfileMutation(
										"identity.update",
										buildJsonObject { put("soul", soul); put("user", user) },
										persistence,
									).isSuccess
								identityMessageIsError = !queued
								identityMessage =
									if (queued) {
									savedSoul = soul
									savedUser = user
									"Saved for sync"
									} else {
										"Could not queue the identity update"
									}
							},
						) { Text("Save identity") }
					}
				}
			}
		}
		item {
			HorizontalDivider()
			Row(
				Modifier.fillMaxWidth(),
				verticalAlignment = Alignment.CenterVertically,
				horizontalArrangement = Arrangement.spacedBy(4.dp),
			) {
				Text("Version history", style = MaterialTheme.typography.titleMedium, modifier = Modifier.weight(1f))
				QuietTab(versionTarget == "soul", "Clara") { versionTarget = "soul" }
				QuietTab(versionTarget == "user", "You") { versionTarget = "user" }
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
									val persistence =
										if (versionTarget == "soul") {
											profileDraftPersistence(nextSoul = version.content, baselineSoul = version.content)
										} else {
											profileDraftPersistence(nextUser = version.content, baselineUser = version.content)
										}
									val result =
										queueProfileMutation(
											"identity.restore",
											buildJsonObject {
												put("target", versionTarget)
												put("version", version.version)
												put(LOCAL_IDENTITY_CONTENT, version.content)
											},
											persistence,
										)
									if (result.isSuccess) {
										if (versionTarget == "soul") {
											soul = version.content
											savedSoul = version.content
										} else {
											user = version.content
											savedUser = version.content
										}
										identityMessageIsError = false
										identityMessage = "Version ${version.version} queued for restore"
									} else {
										identityMessageIsError = true
										identityMessage = "Could not queue version ${version.version} for restore"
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

internal fun storedProfileTextDraft(draft: ProfileTextDraft): String =
	buildJsonObject {
		draft.label?.let { put("label", it) }
		draft.soul?.let { put("soul", it) }
		draft.user?.let { put("user", it) }
	}.toString()

internal fun parseStoredProfileTextDraft(value: String?): ProfileTextDraft? =
	runCatching {
		if (value == null) return null
		val row = Json.parseToJsonElement(value) as JsonObject
		ProfileTextDraft(row.string("label"), row.string("soul"), row.string("user"))
	}.getOrNull()

internal fun storedProfilePinDraft(draft: ProfilePinDraft): String =
	buildJsonObject {
		put("pin", draft.pin)
		put("confirmation", draft.confirmation)
	}.toString()

internal fun parseStoredProfilePinDraft(value: String?): ProfilePinDraft? =
	runCatching {
		if (value == null) return null
		val row = Json.parseToJsonElement(value) as JsonObject
		ProfilePinDraft(
			pin = row.string("pin") ?: return null,
			confirmation = row.string("confirmation") ?: return null,
		)
	}.getOrNull()

private fun formatVersionTime(timestamp: Long): String {
	if (timestamp <= 0) return "Unknown time"
	return DateTimeFormatter.ofPattern("d MMM yyyy, HH:mm").withZone(ZoneId.systemDefault()).format(Instant.ofEpochMilli(timestamp))
}
