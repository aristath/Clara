package clara.app.system.contacts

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

data class PhoneContactDraft(
	val mode: PhoneContactCollectionMode,
	val fields: Set<PhoneContactField>,
)

/** Encrypted storage for an unfinished contact-collection authority selection. */
class PhoneContactDraftStore(
	context: Context,
) {
	private val encrypted = SensitiveDraftStore(context.applicationContext)

	fun load(): Result<PhoneContactDraft?> =
		encrypted.loadResult(DRAFT_KEY).mapCatching { stored -> stored?.let(::decodePhoneContactDraft) }

	fun save(draft: PhoneContactDraft): Boolean =
		runCatching { encrypted.save(DRAFT_KEY, encodePhoneContactDraft(draft)) }.isSuccess

	fun clear(): Boolean = runCatching { encrypted.save(DRAFT_KEY, null) }.isSuccess

	companion object {
		internal const val DRAFT_KEY = "phone-access:contact-authority:v1"
	}
}

internal fun encodePhoneContactDraft(draft: PhoneContactDraft): String =
	buildJsonObject {
		put("schemaVersion", 1)
		put("mode", draft.mode.wireName)
		put("fields", JsonArray(draft.fields.map(PhoneContactField::wireName).sorted().map(::JsonPrimitive)))
	}.toString()

internal fun decodePhoneContactDraft(stored: String): PhoneContactDraft {
	val root = Json.parseToJsonElement(stored).jsonObject
	require(root["schemaVersion"]?.jsonPrimitive?.intOrNull == 1) { "Unsupported contact draft version" }
	val modeValue = requireNotNull(root["mode"]?.jsonPrimitive?.content) { "Contact mode is missing" }
	val mode = PhoneContactCollectionMode.entries.firstOrNull { it.wireName == modeValue }
	requireNotNull(mode) { "Contact mode is invalid" }
	val fields =
		requireNotNull(root["fields"]?.jsonArray) { "Contact fields are missing" }
			.mapTo(sortedSetOf()) { value ->
				requireNotNull(PhoneContactField.fromWireName(value.jsonPrimitive.content)) { "Contact field is invalid" }
			}
	return PhoneContactDraft(mode, fields)
}
