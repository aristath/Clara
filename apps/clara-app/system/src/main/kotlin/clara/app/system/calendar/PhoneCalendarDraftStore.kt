package clara.app.system.calendar

import android.content.Context
import clara.app.system.security.SensitiveDraftStore
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put

data class PhoneCalendarDraft(
	val selectedProviderIds: Set<String>,
) {
	init {
		require(selectedProviderIds.size <= 10_000) { "Calendar selection is too large" }
		require(selectedProviderIds.all { it.isNotBlank() && it.length <= 100 && it.none(Char::isISOControl) }) {
			"Calendar provider identity is invalid"
		}
	}
}

/** Encrypted storage for an unfinished Android calendar selection. */
class PhoneCalendarDraftStore(
	context: Context,
) {
	private val encrypted = SensitiveDraftStore(context.applicationContext)

	fun load(): Result<PhoneCalendarDraft?> =
		encrypted.loadResult(DRAFT_KEY).mapCatching { stored -> stored?.let(::decodePhoneCalendarDraft) }

	fun save(draft: PhoneCalendarDraft): Boolean =
		runCatching { encrypted.save(DRAFT_KEY, encodePhoneCalendarDraft(draft)) }.isSuccess

	fun clear(): Boolean = runCatching { encrypted.save(DRAFT_KEY, null) }.isSuccess

	companion object {
		internal const val DRAFT_KEY = "phone-access:calendar-selection:v1"
	}
}

internal fun encodePhoneCalendarDraft(draft: PhoneCalendarDraft): String =
	buildJsonObject {
		put("schemaVersion", 1)
		put("selectedProviderIds", JsonArray(draft.selectedProviderIds.sorted().map(::JsonPrimitive)))
	}.toString()

internal fun decodePhoneCalendarDraft(stored: String): PhoneCalendarDraft {
	val root = Json.parseToJsonElement(stored).jsonObject
	require(root["schemaVersion"]?.jsonPrimitive?.intOrNull == 1) { "Unsupported calendar draft version" }
	val selected =
		requireNotNull(root["selectedProviderIds"]?.jsonArray) { "Calendar selection is missing" }
			.mapTo(linkedSetOf()) { it.jsonPrimitive.content }
	return PhoneCalendarDraft(selected)
}
