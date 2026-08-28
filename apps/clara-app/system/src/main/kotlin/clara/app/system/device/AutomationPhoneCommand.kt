package clara.app.system.device

import android.content.Context
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

private val LOCALLY_AUTHORIZED_COMMANDS =
	setOf("flashlight_set", "volume_adjust", "media_control")

/** Execute only the bounded command kinds Core may place in an offline execution grant. */
internal fun executeAutomationPhoneCommand(
	context: Context,
	runId: String,
	ruleId: String,
	commandKind: String,
	payload: JsonObject,
	startedAt: Long,
): String {
	require(commandKind in LOCALLY_AUTHORIZED_COMMANDS) { "This phone action is not authorized for offline execution." }
	val row =
		buildJsonObject {
			for ((key, value) in payload) put(key, value)
			put("id", runId)
			put("kind", commandKind)
			put("requested_by", "automation:$ruleId")
			put("confirmation_policy", "always")
			put("created_at", startedAt)
			put("expires_at", Math.addExact(startedAt, COMMAND_VALIDITY_MS))
		}
	val command = parsePhoneDeviceCommands(listOf(row.toString())).singleOrNull()
		?: error("The granted phone action is invalid.")
	return executeDirectDeviceAction(context, command)
}

private const val COMMAND_VALIDITY_MS = 15 * 60_000L
