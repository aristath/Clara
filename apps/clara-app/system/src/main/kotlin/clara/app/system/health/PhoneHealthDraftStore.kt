package clara.app.system.health

import android.content.Context
import clara.app.system.security.SensitiveDraftStore
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.longOrNull
import kotlinx.serialization.json.put

data class PhoneHealthDraft(
	val configuration: PhoneHealthConfiguration,
	val retentionInput: String = configuration.retentionDays.toString(),
) {
	init {
		require(retentionInput.length <= 4 && retentionInput.all(Char::isDigit)) { "Health retention draft is invalid" }
	}
}

/** Encrypted, process- and upgrade-safe storage for unfinished Health Connect authority edits. */
class PhoneHealthDraftStore(
	context: Context,
) {
	private val encrypted = SensitiveDraftStore(context.applicationContext)

	fun load(): Result<PhoneHealthDraft?> =
		encrypted.loadResult(DRAFT_KEY).mapCatching { stored -> stored?.let(::decodePhoneHealthDraft) }

	fun save(draft: PhoneHealthDraft): Boolean =
		runCatching { encrypted.save(DRAFT_KEY, encodePhoneHealthDraft(draft)) }.isSuccess

	fun clear(): Boolean = runCatching { encrypted.save(DRAFT_KEY, null) }.isSuccess

	companion object {
		internal const val DRAFT_KEY = "phone-access:health-configuration:v1"
	}
}

internal fun encodePhoneHealthDraft(draft: PhoneHealthDraft): String =
	buildJsonObject {
		put("schemaVersion", 1)
		put("configuration", draft.configuration.toPayload())
		put("retentionInput", draft.retentionInput)
	}.toString()

internal fun decodePhoneHealthDraft(stored: String): PhoneHealthDraft {
	val root = Json.parseToJsonElement(stored).jsonObject
	require(root["schemaVersion"]?.jsonPrimitive?.intOrNull == 1) { "Unsupported health draft version" }
	val payload = requireNotNull(root["configuration"]?.jsonObject) { "Health draft configuration is missing" }
	val required =
		setOf(
			"enabled",
			"readTypes",
			"writeTypes",
			"historyDays",
			"backgroundRead",
			"retentionDays",
			"updatedAt",
		)
	require(payload.keys.containsAll(required)) { "Health draft is incomplete" }
	val enabled = requireNotNull(payload["enabled"]?.jsonPrimitive?.booleanOrNull) { "Health enabled value is invalid" }
	val readTypes = payload["readTypes"]!!.jsonArray.mapTo(sortedSetOf()) { it.jsonPrimitive.content }
	val writeTypes = payload["writeTypes"]!!.jsonArray.mapTo(sortedSetOf()) { it.jsonPrimitive.content }
	val historyDays = requireNotNull(payload["historyDays"]?.jsonPrimitive?.intOrNull) { "Health history range is invalid" }
	val backgroundRead = requireNotNull(payload["backgroundRead"]?.jsonPrimitive?.booleanOrNull) { "Health background value is invalid" }
	val retentionDays = requireNotNull(payload["retentionDays"]?.jsonPrimitive?.intOrNull) { "Health retention is invalid" }
	val updatedAt = requireNotNull(payload["updatedAt"]?.jsonPrimitive?.longOrNull) { "Health revision is invalid" }
	val retentionInput = requireNotNull(root["retentionInput"]?.jsonPrimitive?.content) { "Health retention draft is missing" }
	return PhoneHealthDraft(
		configuration =
			PhoneHealthConfiguration(
				enabled = enabled,
				readTypes = readTypes,
				writeTypes = writeTypes,
				historyDays = historyDays,
				backgroundRead = backgroundRead,
				retentionDays = retentionDays,
				updatedAt = updatedAt,
			),
		retentionInput = retentionInput,
	)
}
