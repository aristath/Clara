package clara.app.ui.screens

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.Button
import androidx.compose.material3.AlertDialog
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
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.unit.dp
import clara.app.system.data.ClaraRepository
import clara.app.system.data.QueuedChangeStatus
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
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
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
	val soulVersion: Int = 0,
	val userVersion: Int = 0,
	val soulNextVersion: Int = soulVersion + 1,
	val userNextVersion: Int = userVersion + 1,
)

internal fun IdentityDocument.withQueuedContent(
	nextSoul: String = soul,
	nextUser: String = user,
	restoredTarget: String? = null,
): IdentityDocument {
	val soulChanged = nextSoul != soul || restoredTarget == "soul"
	val userChanged = nextUser != user || restoredTarget == "user"
	return copy(
		soul = nextSoul,
		user = nextUser,
		soulVersion = if (soulChanged) soulNextVersion else soulVersion,
		userVersion = if (userChanged) userNextVersion else userVersion,
		soulNextVersion = if (soulChanged) soulNextVersion + 1 else soulNextVersion,
		userNextVersion = if (userChanged) userNextVersion + 1 else userNextVersion,
	)
}

data class IdentityVersionRow(
	val version: Int,
	val content: String,
	val updatedAt: Long,
)

internal data class ProfileTextDraft(
	val label: String? = null,
	val soul: String? = null,
	val user: String? = null,
	val soulVersion: Int? = null,
	val userVersion: Int? = null,
	val soulNextVersion: Int? = null,
	val userNextVersion: Int? = null,
)

internal fun identityTextDraft(soul: String, user: String, baseline: IdentityDocument) = ProfileTextDraft(
	soul = soul.takeIf { it != baseline.soul },
	user = user.takeIf { it != baseline.user },
	soulVersion = baseline.soulVersion.takeIf { soul != baseline.soul },
	userVersion = baseline.userVersion.takeIf { user != baseline.user },
	soulNextVersion = baseline.soulNextVersion.takeIf { soul != baseline.soul },
	userNextVersion = baseline.userNextVersion.takeIf { user != baseline.user },
)

internal fun identityReviewContent(current: IdentityDocument, latest: IdentityDocument, editedTargets: Set<String>, keepEdits: Boolean) = latest.copy(
	soul = if (keepEdits && "soul" in editedTargets) current.soul else latest.soul,
	user = if (keepEdits && "user" in editedTargets) current.user else latest.user,
)

private data class IdentityReview(val latest: IdentityDocument, val failedKeys: List<String>, val editedTargets: Set<String>)
private val IDENTITY_OPERATIONS = setOf("identity.update", "identity.restore")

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
	val versions = value["versions"] as? JsonObject
	val nextVersions = value["nextVersions"] as? JsonObject
	val soulVersion = versions?.string("soul")?.toIntOrNull() ?: 0
	val userVersion = versions?.string("user")?.toIntOrNull() ?: 0
	return IdentityDocument(
		value.string("soul").orEmpty(), value.string("user").orEmpty(), soulVersion, userVersion,
		nextVersions?.string("soul")?.toIntOrNull() ?: (soulVersion + 1),
		nextVersions?.string("user")?.toIntOrNull() ?: (userVersion + 1),
	)
}

internal fun identityEditPayload(next: IdentityDocument, baseline: IdentityDocument): JsonObject = buildJsonObject {
	if (next.soul != baseline.soul) put("soul", next.soul)
	if (next.user != baseline.user) put("user", next.user)
	put("expectedVersions", buildJsonObject {
		if (next.soul != baseline.soul) put("soul", baseline.soulVersion)
		if (next.user != baseline.user) put("user", baseline.userVersion)
	})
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
	val actionScope = rememberCoroutineScope()
	var restoredDraft by remember(repository) { mutableStateOf<ProfileTextDraft?>(null) }
	var draftsLoaded by remember(repository) { mutableStateOf(false) }
	var reload by remember { mutableIntStateOf(0) }
	var loading by remember { mutableStateOf(true) }
	var error by remember { mutableStateOf<String?>(null) }
	var profile by remember { mutableStateOf<ProfileDetails?>(null) }
	var label by remember { mutableStateOf("") }
	var savedLabel by remember { mutableStateOf("") }
	var pin by remember(repository) { mutableStateOf("") }
	var pinConfirmation by remember(repository) { mutableStateOf("") }
	var soul by remember { mutableStateOf("") }
	var user by remember { mutableStateOf("") }
	var savedIdentity by remember { mutableStateOf(IdentityDocument("", "")) }
	var soulVersions by remember { mutableStateOf<List<IdentityVersionRow>>(emptyList()) }
	var userVersions by remember { mutableStateOf<List<IdentityVersionRow>>(emptyList()) }
	var versionTarget by remember { mutableStateOf("soul") }
	var accountMessage by remember { mutableStateOf<String?>(null) }
	var accountMessageIsError by remember { mutableStateOf(false) }
	var identityMessage by remember { mutableStateOf<String?>(null) }
	var identityMessageIsError by remember { mutableStateOf(false) }
	var identityReview by remember { mutableStateOf<IdentityReview?>(null) }
	var identityReviewBusy by remember { mutableStateOf(false) }

	fun profileDraftPersistence(
		nextLabel: String = label,
		nextSoul: String = soul,
		nextUser: String = user,
		nextPin: String = pin,
		nextPinConfirmation: String = pinConfirmation,
		baselineLabel: String = savedLabel,
		baselineIdentity: IdentityDocument = savedIdentity,
		baselineSoul: String = baselineIdentity.soul,
		baselineUser: String = baselineIdentity.user,
	): ProfileDraftPersistence {
		val draft =
			identityTextDraft(nextSoul, nextUser, baselineIdentity.copy(soul = baselineSoul, user = baselineUser)).copy(
				label = nextLabel.takeIf { it != baselineLabel },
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

	suspend fun acceptDraftPersistence(persistence: ProfileDraftPersistence) {
		restoredDraft = persistence.text
		// The encrypted row is authoritative; this only retires a pre-migration plaintext draft.
		runCatching { repository.saveDraft(PROFILE_TEXT_DRAFT_KEY, null) }
	}

	suspend fun persistDrafts(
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

	suspend fun queueProfileMutation(
		op: String,
		payload: JsonObject,
		persistence: ProfileDraftPersistence,
	): Result<Unit> {
		val result = repository.mutateWithSensitiveDraftUpdates(op, payload, persistence.updates)
		if (result.isSuccess) acceptDraftPersistence(persistence)
		return result
	}

	suspend fun reviewLatestIdentity() {
		identityReviewBusy = true
		try {
			val queued = repository.queuedChanges(IDENTITY_OPERATIONS)
			if (queued.any { it.status != QueuedChangeStatus.FAILED }) {
				identityMessage = "Wait for the queued identity changes to sync, then review again."
				return
			}
			val latest = repository.read("identity.get", includeQueuedChanges = false).getOrThrow()
			val editedTargets = buildSet {
				if (soul != savedIdentity.soul || restoredDraft?.soul != null) add("soul")
				if (user != savedIdentity.user || restoredDraft?.user != null) add("user")
				for (change in queued) {
					if (change.operation == "identity.update") addAll(listOf("soul", "user").filter { it in change.payload })
					if (change.operation == "identity.restore") change.payload.string("target")?.let { add(it) }
				}
			}
			identityReview = IdentityReview(
				parseIdentityDocument(latest as? JsonObject) ?: error("Latest identity is unavailable"),
				queued.map { it.idemKey },
				editedTargets,
			)
		} catch (failure: Exception) {
			identityMessage = failure.message ?: "Could not read the latest identity"
			identityMessageIsError = true
		} finally {
			identityReviewBusy = false
		}
	}

	suspend fun resolveIdentityReview(review: IdentityReview, keepEdits: Boolean) {
		identityReviewBusy = true
		try {
			if (repository.queuedChanges(IDENTITY_OPERATIONS).any { it.status != QueuedChangeStatus.FAILED })
				error("Wait for the queued identity changes to sync, then review again.")
			val chosen = identityReviewContent(IdentityDocument(soul, user), review.latest, review.editedTargets, keepEdits)
			val nextSoul = chosen.soul
			val nextUser = chosen.user
			val persistence = profileDraftPersistence(nextSoul = nextSoul, nextUser = nextUser, baselineIdentity = review.latest)
			// Preserve the chosen text durably before retiring any rejected outbox copies.
			repository.replaceSensitiveDrafts(persistence.updates).getOrThrow()
			acceptDraftPersistence(persistence)
			val failed = repository.failedChanges().map { it.idemKey }.toSet()
			for (key in review.failedKeys.filter { it in failed }) repository.discardFailedChange(key).getOrThrow()
			savedIdentity = review.latest
			soul = nextSoul
			user = nextUser
			identityReview = null
			identityMessageIsError = false
			identityMessage = if (keepEdits) "Your edits are kept. Save identity to apply them." else "Using Clara's latest identity."
		} catch (failure: Exception) {
			identityMessage = failure.message ?: "Could not resolve the identity draft"
			identityMessageIsError = true
		} finally {
			identityReviewBusy = false
		}
	}

	LaunchedEffect(repository) {
		restoredDraft =
			parseStoredProfileTextDraft(
				repository.loadSensitiveDraft(PROFILE_TEXT_DRAFT_KEY) ?: repository.loadDraft(PROFILE_TEXT_DRAFT_KEY),
			)
		parseStoredProfilePinDraft(repository.loadSensitiveDraft(PROFILE_PIN_DRAFT_KEY))?.let {
			pin = it.pin
			pinConfirmation = it.confirmation
		}
		draftsLoaded = true
	}

	LaunchedEffect(reload, draftsLoaded) {
		if (!draftsLoaded) return@LaunchedEffect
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
			savedIdentity = it.copy(
				soulVersion = if (restoredDraft?.soul != null) restoredDraft?.soulVersion ?: -1 else it.soulVersion,
				userVersion = if (restoredDraft?.user != null) restoredDraft?.userVersion ?: -1 else it.userVersion,
				soulNextVersion = if (restoredDraft?.soul != null) restoredDraft?.soulNextVersion ?: it.soulNextVersion else it.soulNextVersion,
				userNextVersion = if (restoredDraft?.user != null) restoredDraft?.userNextVersion ?: it.userNextVersion else it.userNextVersion,
			)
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

	fun requestDraftPersistence(
		nextLabel: String = label,
		nextSoul: String = soul,
		nextUser: String = user,
		nextPin: String = pin,
		nextPinConfirmation: String = pinConfirmation,
	) {
		if (!draftsLoaded || loading) return
		clara.app.ui.DurableUiWrites.launch {
			if (!persistDrafts(nextLabel, nextSoul, nextUser, nextPin, nextPinConfirmation)) {
				accountMessage = "Couldn’t save this draft securely on the phone. Free storage and try again."
				accountMessageIsError = true
			} else if (accountMessage?.startsWith("Couldn’t save this draft securely") == true) {
				accountMessage = null
				accountMessageIsError = false
			}
		}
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
						onValueChange = { label = it; accountMessage = null; accountMessageIsError = false; requestDraftPersistence(nextLabel = it) },
						label = { Text("Display name") },
						singleLine = true,
						modifier = Modifier.fillMaxWidth().testTag("profile-label"),
					)
					OutlinedTextField(
						value = pin,
						onValueChange = { value -> pin = value.filter(Char::isDigit).take(4); accountMessage = null; accountMessageIsError = false; requestDraftPersistence(nextPin = pin) },
						label = { Text("New PIN (optional)") },
						keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.NumberPassword),
						visualTransformation = PasswordVisualTransformation(),
						singleLine = true,
						modifier = Modifier.fillMaxWidth().testTag("profile-pin"),
					)
					OutlinedTextField(
						value = pinConfirmation,
						onValueChange = { value -> pinConfirmation = value.filter(Char::isDigit).take(4); accountMessage = null; accountMessageIsError = false; requestDraftPersistence(nextPinConfirmation = pinConfirmation) },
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
							onClick = { actionScope.launch {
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
							} },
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
						onValueChange = { soul = it; identityMessage = null; identityMessageIsError = false; requestDraftPersistence(nextSoul = it) },
						label = { Text("Clara's identity") },
						minLines = 6,
						modifier = Modifier.fillMaxWidth().testTag("profile-soul"),
					)
					OutlinedTextField(
						value = user,
						onValueChange = { user = it; identityMessage = null; identityMessageIsError = false; requestDraftPersistence(nextUser = it) },
						label = { Text("About you") },
						minLines = 6,
						modifier = Modifier.fillMaxWidth().testTag("profile-user"),
					)
					identityMessage?.let {
						Text(it, color = if (identityMessageIsError) MaterialTheme.colorScheme.error else MaterialTheme.colorScheme.primary)
					}
					Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.End) {
						TextButton(enabled = !loading && !identityReviewBusy, onClick = { actionScope.launch { reviewLatestIdentity() } }) { Text("Review latest identity") }
						Button(
							enabled = !loading && !identityReviewBusy && (soul != savedIdentity.soul || user != savedIdentity.user),
							onClick = { actionScope.launch {
								val edit = IdentityDocument(soul, user)
								val baseline = savedIdentity
								val persistence = profileDraftPersistence(baselineSoul = soul, baselineUser = user)
								val queued =
									queueProfileMutation(
										"identity.update",
										identityEditPayload(edit, baseline),
										persistence,
									).isSuccess
								identityMessageIsError = !queued
								identityMessage =
									if (queued) {
										savedIdentity = baseline.withQueuedContent(edit.soul, edit.user)
									"Saved for sync"
									} else {
										"Could not queue the identity update"
									}
							} },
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
								onClick = { actionScope.launch {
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
												put("expectedVersion", if (versionTarget == "soul") savedIdentity.soulVersion else savedIdentity.userVersion)
												put(LOCAL_IDENTITY_CONTENT, version.content)
											},
											persistence,
										)
									if (result.isSuccess) {
										if (versionTarget == "soul") {
											savedIdentity = savedIdentity.withQueuedContent(nextSoul = version.content, restoredTarget = "soul")
											soul = version.content
										} else {
											savedIdentity = savedIdentity.withQueuedContent(nextUser = version.content, restoredTarget = "user")
											user = version.content
										}
										identityMessageIsError = false
										identityMessage = "Version ${version.version} queued for restore"
									} else {
										identityMessageIsError = true
										identityMessage = "Could not queue version ${version.version} for restore"
									}
								} },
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
	identityReview?.let { review ->
		AlertDialog(
			onDismissRequest = { if (!identityReviewBusy) identityReview = null },
			title = { Text("Review latest identity") },
			text = {
				Column(Modifier.heightIn(max = 320.dp).verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(8.dp)) {
					Text("Your edits are still in the form. Keep them using the versions shown below, or replace them with Clara's latest text.")
					if (identityMessageIsError) identityMessage?.let { Text(it, color = MaterialTheme.colorScheme.error) }
					Text("Clara's identity · version ${review.latest.soulVersion}", style = MaterialTheme.typography.titleSmall)
					Text(review.latest.soul.ifBlank { "Empty document" })
					Text("About you · version ${review.latest.userVersion}", style = MaterialTheme.typography.titleSmall)
					Text(review.latest.user.ifBlank { "Empty document" })
				}
			},
			confirmButton = {
				TextButton(enabled = !identityReviewBusy, onClick = { actionScope.launch { resolveIdentityReview(review, true) } }) { Text("Keep my edits") }
			},
			dismissButton = {
				Row {
					TextButton(enabled = !identityReviewBusy, onClick = { actionScope.launch { resolveIdentityReview(review, false) } }) { Text("Use Clara's version") }
					TextButton(enabled = !identityReviewBusy, onClick = { identityReview = null }) { Text("Cancel") }
				}
			},
		)
	}
}

internal fun storedProfileTextDraft(draft: ProfileTextDraft): String =
	buildJsonObject {
		draft.label?.let { put("label", it) }
		draft.soul?.let { put("soul", it) }
		draft.user?.let { put("user", it) }
		draft.soulVersion?.let { put("soulVersion", it) }
		draft.userVersion?.let { put("userVersion", it) }
		draft.soulNextVersion?.let { put("soulNextVersion", it) }
		draft.userNextVersion?.let { put("userNextVersion", it) }
	}.toString()

internal fun parseStoredProfileTextDraft(value: String?): ProfileTextDraft? =
	runCatching {
		if (value == null) return null
		val row = Json.parseToJsonElement(value) as JsonObject
		ProfileTextDraft(
			row.string("label"), row.string("soul"), row.string("user"),
			row.string("soulVersion")?.toIntOrNull(), row.string("userVersion")?.toIntOrNull(),
			row.string("soulNextVersion")?.toIntOrNull(), row.string("userNextVersion")?.toIntOrNull(),
		)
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
