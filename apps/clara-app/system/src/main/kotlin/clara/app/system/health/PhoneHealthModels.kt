package clara.app.system.health

import androidx.health.connect.client.permission.HealthPermission
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

enum class PhoneHealthAvailability {
	AVAILABLE,
	UPDATE_REQUIRED,
	UNAVAILABLE,
}

data class PhoneHealthConfiguration(
	val enabled: Boolean = false,
	val readTypes: Set<String> = emptySet(),
	val writeTypes: Set<String> = emptySet(),
	val historyDays: Int = 30,
	val backgroundRead: Boolean = false,
	val retentionDays: Int = 365,
	val updatedAt: Long = 0,
) {
	init {
		val known = PhoneHealthCatalog.records.mapTo(hashSetOf(), PhoneHealthRecordDefinition::id)
		require(readTypes.all(known::contains) && writeTypes.all(known::contains)) { "Unsupported Health Connect record type" }
		require(historyDays in HISTORY_DAYS) { "Unsupported Health Connect history range" }
		require(retentionDays in 1..3_650) { "Health retention must be between 1 and 3650 days" }
		require(enabled || readTypes.isEmpty() && writeTypes.isEmpty()) { "Disabled Health Connect cannot retain data scopes" }
		require(!backgroundRead || enabled && readTypes.isNotEmpty()) { "Background Health Connect requires a read scope" }
		require(updatedAt >= 0) { "Health configuration timestamp is invalid" }
	}

	fun toPayload(): JsonObject =
		buildJsonObject {
			put("enabled", enabled)
			put("readTypes", JsonArray(readTypes.sorted().map(::JsonPrimitive)))
			put("writeTypes", JsonArray(writeTypes.sorted().map(::JsonPrimitive)))
			put("historyDays", historyDays)
			put("backgroundRead", backgroundRead)
			put("retentionDays", retentionDays)
			put("updatedAt", updatedAt)
		}

	companion object {
		val HISTORY_DAYS = setOf(7, 30, 90, 365, 3_650)
	}
}

data class PhoneHealthTypeGrant(
	val read: Boolean,
	val write: Boolean,
)

data class PhoneHealthAccessState(
	val availability: PhoneHealthAvailability,
	val desired: PhoneHealthConfiguration,
	val effective: PhoneHealthConfiguration,
	val typeGrants: Map<String, PhoneHealthTypeGrant>,
	val backgroundReadSupported: Boolean,
	val historyReadSupported: Boolean,
	val backgroundReadGranted: Boolean,
	val historyReadGranted: Boolean,
	val pendingChanges: Int,
	val failedChanges: Int,
	val lastCollectedAt: Long?,
	val lastSyncedAt: Long?,
	val error: String?,
)

fun phoneHealthPermissions(
	readTypes: Set<String>,
	writeTypes: Set<String>,
	historyDays: Int,
	backgroundRead: Boolean,
): Set<String> =
	buildSet {
		for (type in readTypes) add(PhoneHealthCatalog.require(type).readPermission)
		for (type in writeTypes) add(PhoneHealthCatalog.require(type).writePermission)
		if (historyDays > 30) add(HealthPermission.PERMISSION_READ_HEALTH_DATA_HISTORY)
		if (backgroundRead) add(HealthPermission.PERMISSION_READ_HEALTH_DATA_IN_BACKGROUND)
	}

internal fun effectivePhoneHealthConfiguration(
	desired: PhoneHealthConfiguration,
	availability: PhoneHealthAvailability,
	grantedPermissions: Set<String>,
	backgroundReadSupported: Boolean,
	historyReadSupported: Boolean,
	now: Long,
): PhoneHealthConfiguration {
	if (!desired.enabled || availability != PhoneHealthAvailability.AVAILABLE) {
		return PhoneHealthConfiguration(updatedAt = now)
	}
	val read = desired.readTypes.filterTo(sortedSetOf()) { PhoneHealthCatalog.require(it).readPermission in grantedPermissions }
	val write = desired.writeTypes.filterTo(sortedSetOf()) { PhoneHealthCatalog.require(it).writePermission in grantedPermissions }
	val history =
		if (
			desired.historyDays > 30 &&
			historyReadSupported &&
			HealthPermission.PERMISSION_READ_HEALTH_DATA_HISTORY in grantedPermissions
		) {
			desired.historyDays
		} else {
			minOf(desired.historyDays, 30)
		}
	val background =
		desired.backgroundRead &&
			read.isNotEmpty() &&
			backgroundReadSupported &&
			HealthPermission.PERMISSION_READ_HEALTH_DATA_IN_BACKGROUND in grantedPermissions
	return desired.copy(
		readTypes = read,
		writeTypes = write,
		historyDays = history,
		backgroundRead = background,
		updatedAt = now,
	)
}
