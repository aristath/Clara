package clara.app.ui.screens

import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull

/** Transient recognition preview; never written into the user's saved composer draft. */
data class VoiceComposerStatus(
	val phase: String,
	val partial: String,
	val error: String,
	val mode: String,
	val wakeDetected: Boolean,
) {
	val label: String?
		get() = when {
			phase == "disabled" -> null
			error.isNotEmpty() -> error
			phase == "starting" -> "Starting microphone…"
			phase == "listening" -> if (mode == "always-on") "Listening" else "Listening for wake word"
			phase == "recording" -> if (wakeDetected) "Wake word detected · Listening" else "Listening · Transcribing"
			phase == "transcribing" -> if (wakeDetected) "Wake word detected · Finishing transcript" else "Finishing transcript…"
			phase == "paused" -> "Listening paused"
			phase == "error" -> "Microphone unavailable"
			else -> null
		}
	val preview: String get() = if (phase in setOf("recording", "transcribing", "error")) partial else ""
}

fun parseVoiceComposerStatus(value: JsonElement?, sessionId: String, clientId: String): VoiceComposerStatus? {
	val row = value as? JsonObject ?: return null
	fun text(key: String) = (row[key] as? JsonPrimitive)?.content.orEmpty()
	if ((row["owned"] as? JsonPrimitive)?.booleanOrNull != true || text("sessionId") != sessionId || text("clientId") != clientId) return null
	val phase = text("phase")
	if (phase !in setOf("disabled", "starting", "listening", "recording", "transcribing", "paused", "error")) return null
	return VoiceComposerStatus(
		phase, text("partial"), text("error"), text("mode"),
		(row["wakeDetected"] as? JsonPrimitive)?.booleanOrNull == true,
	)
}
