package clara.app.system.health

import android.content.Context
import androidx.health.connect.client.HealthConnectClient
import androidx.health.connect.client.HealthConnectFeatures
import androidx.health.connect.client.permission.HealthPermission
import clara.app.system.security.SensitivePayloadCodec
import clara.app.system.service.ClaraBackgroundSync
import clara.app.system.service.DataSyncService
import clara.app.system.sync.MirrorDb
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.longOrNull
import kotlinx.serialization.json.put
import java.util.UUID

data class PhoneHealthPlatformSnapshot(
	val availability: PhoneHealthAvailability,
	val grantedPermissions: Set<String> = emptySet(),
	val backgroundReadSupported: Boolean = false,
	val historyReadSupported: Boolean = false,
)

fun interface PhoneHealthPermissionSource {
	suspend fun snapshot(): PhoneHealthPlatformSnapshot
}

class AndroidPhoneHealthPermissionSource(
	context: Context,
) : PhoneHealthPermissionSource {
	private val appContext = context.applicationContext

	override suspend fun snapshot(): PhoneHealthPlatformSnapshot {
		val availability =
			when (HealthConnectClient.getSdkStatus(appContext)) {
				HealthConnectClient.SDK_AVAILABLE -> PhoneHealthAvailability.AVAILABLE
				HealthConnectClient.SDK_UNAVAILABLE_PROVIDER_UPDATE_REQUIRED -> PhoneHealthAvailability.UPDATE_REQUIRED
				else -> PhoneHealthAvailability.UNAVAILABLE
			}
		if (availability != PhoneHealthAvailability.AVAILABLE) return PhoneHealthPlatformSnapshot(availability)
		val client = HealthConnectClient.getOrCreate(appContext)
		return PhoneHealthPlatformSnapshot(
			availability = availability,
			grantedPermissions = client.permissionController.getGrantedPermissions(),
			backgroundReadSupported =
				client.features.getFeatureStatus(HealthConnectFeatures.FEATURE_READ_HEALTH_DATA_IN_BACKGROUND) ==
					HealthConnectFeatures.FEATURE_STATUS_AVAILABLE,
			historyReadSupported =
				client.features.getFeatureStatus(HealthConnectFeatures.FEATURE_READ_HEALTH_DATA_HISTORY) ==
					HealthConnectFeatures.FEATURE_STATUS_AVAILABLE,
		)
	}
}

enum class PhoneHealthChangeResult {
	QUEUED,
	UNCHANGED,
	INVALID,
	PLATFORM_UNAVAILABLE,
}

/** Owns granular Health Connect authority and its encrypted collection cursor state. */
class PhoneHealthAccess(
	context: Context,
	private val permissionSource: PhoneHealthPermissionSource = AndroidPhoneHealthPermissionSource(context),
	private val now: () -> Long = System::currentTimeMillis,
) {
	private val appContext = context.applicationContext
	private val preferences = appContext.getSharedPreferences(PREFERENCES, Context.MODE_PRIVATE)
	private val codec = SensitivePayloadCodec(appContext)

	suspend fun state(): PhoneHealthAccessState {
		val stored = load()
		val platform =
			runCatching { permissionSource.snapshot() }.getOrElse {
				return stateForFailure(stored, it.safeMessage())
			}
		val effective = effective(stored.desired, platform, stored.published.updatedAt)
		val summary = withDb(MirrorDb::phoneHealthDataSummary)
		return PhoneHealthAccessState(
			availability = platform.availability,
			desired = stored.desired,
			effective = effective,
			typeGrants =
				PhoneHealthCatalog.records.associate { definition ->
					definition.id to
						PhoneHealthTypeGrant(
							read = definition.readPermission in platform.grantedPermissions,
							write = definition.writePermission in platform.grantedPermissions,
						)
				},
			backgroundReadSupported = platform.backgroundReadSupported,
			historyReadSupported = platform.historyReadSupported,
			backgroundReadGranted = HealthPermission.PERMISSION_READ_HEALTH_DATA_IN_BACKGROUND in platform.grantedPermissions,
			historyReadGranted = HealthPermission.PERMISSION_READ_HEALTH_DATA_HISTORY in platform.grantedPermissions,
			pendingChanges = summary.pending,
			failedChanges = summary.failed,
			lastCollectedAt = stored.lastCollectedAt,
			lastSyncedAt = stored.lastSyncedAt,
			error = stored.error,
		)
	}

	suspend fun configure(configuration: PhoneHealthConfiguration): PhoneHealthChangeResult =
		configureInternal(configuration, allowUnavailableContraction = false)

	private suspend fun configureInternal(
		configuration: PhoneHealthConfiguration,
		allowUnavailableContraction: Boolean,
	): PhoneHealthChangeResult {
		val desired = configuration.copy(updatedAt = 0)
		val stored = load()
		val platform =
			runCatching { permissionSource.snapshot() }.getOrElse {
				if (allowUnavailableContraction) {
					return publish(stored.copy(desired = desired), PhoneHealthConfiguration(updatedAt = nextRevision(stored)))
				}
				return recordError(it.safeMessage())
			}
		if (desired.enabled && platform.availability != PhoneHealthAvailability.AVAILABLE && !allowUnavailableContraction) {
			return PhoneHealthChangeResult.PLATFORM_UNAVAILABLE
		}
		val effective = effective(desired, platform, nextRevision(stored))
		if (
			stored.desired.sameAuthority(desired) &&
			stored.published.sameAuthority(effective) &&
			stored.pendingConfigurationIdemKey == null
		) {
			return PhoneHealthChangeResult.UNCHANGED
		}
		return publish(stored.copy(desired = desired), effective)
	}

	/** Re-publishes the exact effective authority after grant, revocation, auto-reset, or feature changes. */
	suspend fun reconcile(db: MirrorDb? = null): PhoneHealthChangeResult {
		val stored = load()
		if (!stored.hasConfiguredCollection()) return PhoneHealthChangeResult.UNCHANGED
		val platform = runCatching { permissionSource.snapshot() }.getOrElse { return recordError(it.safeMessage()) }
		val effective = effective(stored.desired, platform, nextRevision(stored))
		if (!stored.published.sameAuthority(effective)) return publish(stored, effective, db)
		val pending = stored.pendingConfigurationIdemKey ?: return PhoneHealthChangeResult.UNCHANGED
		val present = withDb(db) { it.outboxItem(pending) != null }
		if (!present) {
			val restored = withDb(db) { it.enqueuePhoneHealthConfiguration(stored.published.toPayload(), pending, true) }
			if (!restored) return recordError("Health Connect configuration could not be restored")
		}
		nudge()
		return PhoneHealthChangeResult.QUEUED
	}

	suspend fun disable(): PhoneHealthChangeResult =
		configureInternal(PhoneHealthConfiguration(), allowUnavailableContraction = true)

	fun hasConfiguredCollection(): Boolean {
		val stored = load()
		return stored.hasConfiguredCollection()
	}

	suspend fun removeTypesAndDeleteData(types: Set<String>): PhoneHealthChangeResult {
		if (types.isEmpty() || types.any { PhoneHealthCatalog.get(it) == null }) return PhoneHealthChangeResult.INVALID
		val stored = load()
		val desired =
			stored.desired.copy(
				readTypes = stored.desired.readTypes - types,
				writeTypes = stored.desired.writeTypes - types,
				backgroundRead = stored.desired.backgroundRead && (stored.desired.readTypes - types).isNotEmpty(),
				updatedAt = 0,
			)
		val configured = configureInternal(desired, allowUnavailableContraction = true)
		if (configured == PhoneHealthChangeResult.INVALID) return configured
		clearChangeTokens(types)
		val key = "phone-health-purge-${UUID.randomUUID()}"
		val payload = buildJsonObject {
			put("scope", "types")
			put("types", JsonArray(types.sorted().map(::JsonPrimitive)))
		}
		val queued = withDb { it.enqueuePhoneHealthPurge(payload, key, discardPendingHealthData = false) }
		if (!queued) return recordError("Health Connect deletion could not be queued")
		nudge()
		return PhoneHealthChangeResult.QUEUED
	}

	/** Deletes Clara's retained copies without changing Android grants or future collection authority. */
	suspend fun deleteRetainedData(types: Set<String>? = null): PhoneHealthChangeResult {
		if (types != null && (types.isEmpty() || types.any { PhoneHealthCatalog.get(it) == null })) {
			return PhoneHealthChangeResult.INVALID
		}
		val key = "phone-health-purge-${UUID.randomUUID()}"
		val payload =
			if (types == null) {
				buildJsonObject { put("scope", "all") }
			} else {
				buildJsonObject {
					put("scope", "types")
					put("types", JsonArray(types.sorted().map(::JsonPrimitive)))
				}
			}
		val queued = withDb { it.enqueuePhoneHealthPurge(payload, key, discardPendingHealthData = false) }
		if (!queued) return recordError("Health Connect deletion could not be queued")
		nudge()
		return PhoneHealthChangeResult.QUEUED
	}

	suspend fun deleteAllData(): PhoneHealthChangeResult {
		val configured = disable()
		if (configured == PhoneHealthChangeResult.INVALID) return configured
		clearChangeTokens()
		val key = "phone-health-purge-${UUID.randomUUID()}"
		val queued =
			withDb {
				it.enqueuePhoneHealthPurge(
					buildJsonObject { put("scope", "all") },
					key,
					discardPendingHealthData = false,
				)
			}
		if (!queued) return recordError("Health Connect deletion could not be queued")
		nudge()
		return PhoneHealthChangeResult.QUEUED
	}

	fun requestedPermissions(configuration: PhoneHealthConfiguration): Set<String> =
		phoneHealthPermissions(
			configuration.readTypes,
			configuration.writeTypes,
			configuration.historyDays,
			configuration.backgroundRead,
		)

	fun changeToken(type: String): String? {
		PhoneHealthCatalog.require(type)
		return load().changeTokens[type]
	}

	fun saveChangeToken(
		type: String,
		token: String,
	): Boolean {
		PhoneHealthCatalog.require(type)
		require(token.isNotBlank() && token.length <= MAX_TOKEN_LENGTH) { "Health Connect change token is invalid" }
		val stored = load()
		if (type !in stored.published.readTypes) return false
		return save(stored.copy(changeTokens = stored.changeTokens + (type to token), error = null))
	}

	fun clearChangeTokens(types: Set<String>? = null): Boolean {
		val stored = load()
		val retained = if (types == null) emptyMap() else stored.changeTokens - types
		return retained == stored.changeTokens || save(stored.copy(changeTokens = retained))
	}

	fun markCollected(at: Long = now()) {
		require(at > 0)
		save(load().copy(lastCollectedAt = at, error = null))
	}

	fun markSynced(
		op: String,
		idemKey: String,
		at: Long = now(),
	) {
		require(at > 0)
		val stored = load()
		save(
			stored.copy(
				pendingConfigurationIdemKey =
					stored.pendingConfigurationIdemKey?.takeUnless { op == OP_CONFIGURE && it == idemKey },
				lastSyncedAt = at,
				error = null,
			),
		)
	}

	fun retryFailedChanges(): Int {
		val retried = withDb(MirrorDb::retryFailedPhoneHealthOutbox)
		if (retried > 0) nudge()
		return retried
	}

	fun recordCollectionError(message: String) {
		recordError(message)
	}

	private fun publish(
		stored: PrivateState,
		effective: PhoneHealthConfiguration,
		db: MirrorDb? = null,
	): PhoneHealthChangeResult {
		val key = "phone-health-config-${UUID.randomUUID()}"
		val removedAuthority =
			!effective.readTypes.containsAll(stored.published.readTypes) ||
				!effective.writeTypes.containsAll(stored.published.writeTypes) ||
				stored.published.enabled && !effective.enabled
		val removedTypes = stored.published.readTypes - effective.readTypes
		val next =
			stored.copy(
				published = effective,
				pendingConfigurationIdemKey = key,
				changeTokens = stored.changeTokens - removedTypes,
				error = null,
			)
		if (!save(next)) return PhoneHealthChangeResult.INVALID
		val queued = withDb(db) { it.enqueuePhoneHealthConfiguration(effective.toPayload(), key, removedAuthority) }
		if (!queued) return recordError("Health Connect configuration could not be queued")
		nudge()
		return PhoneHealthChangeResult.QUEUED
	}

	private fun effective(
		desired: PhoneHealthConfiguration,
		platform: PhoneHealthPlatformSnapshot,
		revision: Long,
	): PhoneHealthConfiguration =
		effectivePhoneHealthConfiguration(
			desired,
			platform.availability,
			platform.grantedPermissions,
			platform.backgroundReadSupported,
			platform.historyReadSupported,
			revision,
		)

	private fun stateForFailure(
		stored: PrivateState,
		message: String,
	): PhoneHealthAccessState {
		val summary = withDb(MirrorDb::phoneHealthDataSummary)
		return PhoneHealthAccessState(
			availability = PhoneHealthAvailability.UNAVAILABLE,
			desired = stored.desired,
			effective = PhoneHealthConfiguration(updatedAt = stored.published.updatedAt),
			typeGrants = PhoneHealthCatalog.records.associate { it.id to PhoneHealthTypeGrant(false, false) },
			backgroundReadSupported = false,
			historyReadSupported = false,
			backgroundReadGranted = false,
			historyReadGranted = false,
			pendingChanges = summary.pending,
			failedChanges = summary.failed,
			lastCollectedAt = stored.lastCollectedAt,
			lastSyncedAt = stored.lastSyncedAt,
			error = message,
		)
	}

	private fun load(): PrivateState {
		val sealed = preferences.getString(KEY_STATE, null) ?: return PrivateState()
		return runCatching {
			val row = Json.parseToJsonElement(codec.decode(PREFERENCE_SCOPE, sealed)).jsonObject
			PrivateState(
				desired = configuration(row["desired"]?.jsonObject),
				published = configuration(row["published"]?.jsonObject),
				pendingConfigurationIdemKey = row.string("pendingConfigurationIdemKey"),
				changeTokens =
					row["changeTokens"]?.jsonObject?.mapNotNull { (type, value) ->
						val token = value.jsonPrimitive.content
						if (PhoneHealthCatalog.get(type) == null || token.isBlank() || token.length > MAX_TOKEN_LENGTH) null else type to token
					}.orEmpty().toMap(),
				lastCollectedAt = row.optionalLong("lastCollectedAt"),
				lastSyncedAt = row.optionalLong("lastSyncedAt"),
				error = row.string("error"),
			)
		}.getOrElse { PrivateState(error = "Encrypted Health Connect settings could not be read") }
	}

	private fun save(state: PrivateState): Boolean {
		val payload =
			buildJsonObject {
				put("desired", state.desired.toPayload())
				put("published", state.published.toPayload())
				put("pendingConfigurationIdemKey", state.pendingConfigurationIdemKey?.let(::JsonPrimitive) ?: JsonNull)
				put("changeTokens", buildJsonObject { state.changeTokens.toSortedMap().forEach { (type, token) -> put(type, token) } })
				put("lastCollectedAt", state.lastCollectedAt?.let(::JsonPrimitive) ?: JsonNull)
				put("lastSyncedAt", state.lastSyncedAt?.let(::JsonPrimitive) ?: JsonNull)
				put("error", state.error?.let(::JsonPrimitive) ?: JsonNull)
			}
		return preferences.edit().putString(KEY_STATE, codec.encode(PREFERENCE_SCOPE, payload.toString())).commit()
	}

	private fun recordError(message: String): PhoneHealthChangeResult {
		save(load().copy(error = message.trim().take(500).ifBlank { "Health Connect operation failed" }))
		return PhoneHealthChangeResult.INVALID
	}

	private fun nextRevision(state: PrivateState): Long = maxOf(now().coerceAtLeast(1), state.published.updatedAt + 1)

	private fun nudge() {
		DataSyncService.INSTANCE?.nudgeWrites() ?: ClaraBackgroundSync.enqueueCatchUp(appContext)
	}

	private inline fun <T> withDb(block: (MirrorDb) -> T): T = MirrorDb(appContext).use(block)

	private inline fun <T> withDb(
		db: MirrorDb?,
		block: (MirrorDb) -> T,
	): T = db?.let(block) ?: withDb(block)

	private data class PrivateState(
		val desired: PhoneHealthConfiguration = PhoneHealthConfiguration(),
		val published: PhoneHealthConfiguration = PhoneHealthConfiguration(),
		val pendingConfigurationIdemKey: String? = null,
		val changeTokens: Map<String, String> = emptyMap(),
		val lastCollectedAt: Long? = null,
		val lastSyncedAt: Long? = null,
		val error: String? = null,
	) {
		fun hasConfiguredCollection(): Boolean =
			desired.enabled || published.enabled || pendingConfigurationIdemKey != null
	}

	companion object {
		private const val PREFERENCES = "clara_phone_health_v1"
		private const val KEY_STATE = "sealed_state"
		private const val PREFERENCE_SCOPE = "phone-health-preferences:v1"
		private const val MAX_TOKEN_LENGTH = 8_192
		const val OP_CONFIGURE = "phone.health.configure"

		fun clear(context: Context): Boolean =
			context.applicationContext.getSharedPreferences(PREFERENCES, Context.MODE_PRIVATE).edit().clear().commit()
	}
}

private fun PhoneHealthConfiguration.sameAuthority(other: PhoneHealthConfiguration): Boolean =
	enabled == other.enabled &&
		readTypes == other.readTypes &&
		writeTypes == other.writeTypes &&
		historyDays == other.historyDays &&
		backgroundRead == other.backgroundRead &&
		retentionDays == other.retentionDays

private fun configuration(value: JsonObject?): PhoneHealthConfiguration {
	if (value == null) return PhoneHealthConfiguration()
	return runCatching {
		PhoneHealthConfiguration(
			enabled = value["enabled"]?.jsonPrimitive?.booleanOrNull == true,
			readTypes = value["readTypes"]?.jsonArray?.mapTo(sortedSetOf()) { it.jsonPrimitive.content }.orEmpty(),
			writeTypes = value["writeTypes"]?.jsonArray?.mapTo(sortedSetOf()) { it.jsonPrimitive.content }.orEmpty(),
			historyDays = value["historyDays"]?.jsonPrimitive?.intOrNull ?: 30,
			backgroundRead = value["backgroundRead"]?.jsonPrimitive?.booleanOrNull == true,
			retentionDays = value["retentionDays"]?.jsonPrimitive?.intOrNull ?: 365,
			updatedAt = value["updatedAt"]?.jsonPrimitive?.longOrNull ?: 0,
		)
	}.getOrElse { PhoneHealthConfiguration() }
}

private fun JsonObject.string(name: String): String? =
	get(name)?.takeUnless { it is JsonNull }?.jsonPrimitive?.content?.trim()?.takeIf(String::isNotEmpty)

private fun JsonObject.optionalLong(name: String): Long? =
	get(name)?.takeUnless { it is JsonNull }?.jsonPrimitive?.longOrNull?.takeIf { it > 0 }

private fun Throwable.safeMessage(): String = message?.trim()?.take(500)?.ifBlank { null } ?: "Health Connect is unavailable"
