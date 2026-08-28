package clara.app.system.security

import android.content.Context
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put

enum class PhoneAccessDraftEditor(
	val wireName: String,
) {
	PHONE_CONTEXT("phone_context"),
	HEALTH_CONNECT("health_connect"),
	CONTACTS("contacts"),
	CALENDARS("calendars"),
	NAMED_PLACE("named_place"),
}

/** Ensures restart restoration presents only the access editor that was actually active. */
class PhoneAccessDraftSessionStore(
	context: Context,
) {
	private val encrypted = SensitiveDraftStore(context.applicationContext)

	fun active(): Result<PhoneAccessDraftEditor?> = synchronized(lock) {
		encrypted.loadResult(ACTIVE_KEY).mapCatching { stored -> stored?.let(::decodePhoneAccessDraftEditor) }
	}

	fun activate(editor: PhoneAccessDraftEditor): Boolean = synchronized(lock) {
		runCatching { encrypted.save(ACTIVE_KEY, encodePhoneAccessDraftEditor(editor)) }.isSuccess
	}

	fun deactivate(editor: PhoneAccessDraftEditor): Boolean = synchronized(lock) {
		val active = active().getOrElse { return@synchronized false }
		if (active != editor) return@synchronized true
		runCatching { encrypted.save(ACTIVE_KEY, null) }.isSuccess
	}

	companion object {
		internal const val ACTIVE_KEY = "phone-access:active-editor:v1"
		private val lock = Any()
	}
}

internal fun encodePhoneAccessDraftEditor(editor: PhoneAccessDraftEditor): String =
	buildJsonObject {
		put("schemaVersion", 1)
		put("editor", editor.wireName)
	}.toString()

internal fun decodePhoneAccessDraftEditor(stored: String): PhoneAccessDraftEditor {
	val root = Json.parseToJsonElement(stored).jsonObject
	require(root["schemaVersion"]?.jsonPrimitive?.intOrNull == 1) { "Unsupported phone-access draft session version" }
	val editor = root["editor"]?.jsonPrimitive?.content
	return requireNotNull(PhoneAccessDraftEditor.entries.firstOrNull { it.wireName == editor }) {
		"Phone-access draft editor is invalid"
	}
}
