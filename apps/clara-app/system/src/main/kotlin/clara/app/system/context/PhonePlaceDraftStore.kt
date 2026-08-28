package clara.app.system.context

import android.content.Context
import clara.app.system.security.SensitiveDraftStore
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import java.util.UUID

data class PhonePlaceDraft(
	val id: String,
	val isNew: Boolean,
	val nameInput: String,
	val latitudeInput: String,
	val longitudeInput: String,
	val radiusInput: String,
	val enabled: Boolean,
) {
	init {
		require(runCatching { UUID.fromString(id) }.getOrNull()?.toString() == id.lowercase()) { "Named-place draft ID is invalid" }
		require(nameInput.length <= 100) { "Named-place draft name is too long" }
		require(latitudeInput.length <= 32 && longitudeInput.length <= 32) { "Named-place draft coordinates are too long" }
		require(radiusInput.length <= 20) { "Named-place draft radius is too long" }
	}

	companion object {
		fun from(place: PhonePlace?): PhonePlaceDraft =
			PhonePlaceDraft(
				id = place?.id ?: UUID.randomUUID().toString(),
				isNew = place == null,
				nameInput = place?.name.orEmpty(),
				latitudeInput = place?.latitude?.toString().orEmpty(),
				longitudeInput = place?.longitude?.toString().orEmpty(),
				radiusInput = (place?.radiusMeters ?: 150.0).toString(),
				enabled = place?.enabled ?: true,
			)
	}
}

/** Encrypted, process- and upgrade-safe storage for an unfinished named-place edit. */
class PhonePlaceDraftStore(
	context: Context,
) {
	private val encrypted = SensitiveDraftStore(context.applicationContext)

	fun load(): Result<PhonePlaceDraft?> =
		encrypted.loadResult(DRAFT_KEY).mapCatching { stored -> stored?.let(::decodePhonePlaceDraft) }

	fun save(draft: PhonePlaceDraft): Boolean =
		runCatching { encrypted.save(DRAFT_KEY, encodePhonePlaceDraft(draft)) }.isSuccess

	fun clear(): Boolean = runCatching { encrypted.save(DRAFT_KEY, null) }.isSuccess

	companion object {
		internal const val DRAFT_KEY = "phone-access:named-place:v1"
	}
}

internal fun encodePhonePlaceDraft(draft: PhonePlaceDraft): String =
	buildJsonObject {
		put("schemaVersion", 1)
		put("id", draft.id)
		put("isNew", draft.isNew)
		put("nameInput", draft.nameInput)
		put("latitudeInput", draft.latitudeInput)
		put("longitudeInput", draft.longitudeInput)
		put("radiusInput", draft.radiusInput)
		put("enabled", draft.enabled)
	}.toString()

internal fun decodePhonePlaceDraft(stored: String): PhonePlaceDraft {
	val root = Json.parseToJsonElement(stored).jsonObject
	require(root["schemaVersion"]?.jsonPrimitive?.intOrNull == 1) { "Unsupported named-place draft version" }
	return PhonePlaceDraft(
		id = requireNotNull(root["id"]?.jsonPrimitive?.content) { "Named-place draft ID is missing" },
		isNew = requireNotNull(root["isNew"]?.jsonPrimitive?.booleanOrNull) { "Named-place draft kind is invalid" },
		nameInput = requireNotNull(root["nameInput"]?.jsonPrimitive?.content) { "Named-place draft name is missing" },
		latitudeInput = requireNotNull(root["latitudeInput"]?.jsonPrimitive?.content) { "Named-place draft latitude is missing" },
		longitudeInput = requireNotNull(root["longitudeInput"]?.jsonPrimitive?.content) { "Named-place draft longitude is missing" },
		radiusInput = requireNotNull(root["radiusInput"]?.jsonPrimitive?.content) { "Named-place draft radius is missing" },
		enabled = requireNotNull(root["enabled"]?.jsonPrimitive?.booleanOrNull) { "Named-place draft enabled value is invalid" },
	)
}
