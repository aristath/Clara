package clara.app.ui.screens

import clara.app.ui.model.arrayValue
import clara.app.ui.model.bool
import clara.app.ui.model.int
import clara.app.ui.model.objectValue
import clara.app.ui.model.string
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.doubleOrNull
import kotlinx.serialization.json.put

data class MemoryContextSettings(
	val enabled: Boolean,
	val limit: Int,
	val minScore: Double,
	val maxChars: Int,
	val timeoutMs: Int,
)

data class ContextCompactionSettings(
	val enabled: Boolean = true,
	val model: String = "",
	val reservePercent: Int = 25,
	val keepRecentTokens: Int = 16_000,
	val summaryMaxTokens: Int = 8_000,
)

data class UserSettings(
	val contextSize: Int,
	val workspace: String,
	val memoryContext: MemoryContextSettings,
	val contextCompaction: ContextCompactionSettings = ContextCompactionSettings(),
)

data class AutonomyMomentSettings(
	val enabled: Boolean,
	val intervalMs: Int,
	val minIdleMs: Int,
)

data class McpVariable(
	val key: String,
	val value: String,
	val configured: Boolean,
)

data class McpServerSettings(
	val name: String,
	val title: String,
	val description: String,
	val transport: String,
	val endpoint: String,
	val args: List<String>,
	val headers: List<McpVariable>,
	val env: List<McpVariable>,
) {
	val configuredSecrets: Int get() = headers.count { it.configured } + env.count { it.configured }
}

data class DeviceSettings(
	val llmBaseUrl: String,
	val llmApiKeyConfigured: Boolean,
	val defaultModel: String,
	val urlSummarizerBaseUrl: String,
	val browserSearchBaseUrl: String,
	val activityHeartbeatMs: Int,
	val soulUpdateEnabled: Boolean,
	val pipeEnabled: Boolean,
	val pipePort: Int,
	val mcpServers: List<McpServerSettings>,
	val autonomy: Map<String, AutonomyMomentSettings>,
	val toolPermissions: JsonObject,
	val toolIntentGuard: JsonObject,
	val memoryStore: JsonObject,
	val audioInputDevice: String = "",
	val audioOutputDevice: String = "",
	val audioAutoPlay: Boolean = true,
	val wakeEnabled: Boolean = false,
	val wakePhrase: String = "Clara",
	val wakeSessionId: String = "",
	val wakeThreshold: String = "0.1",
)

data class ClaraSettings(
	val user: UserSettings,
	val device: DeviceSettings,
)

data class AudioOutputChoice(val id: String, val label: String, val available: Boolean)

fun parseAudioOutputs(value: JsonObject?): List<AudioOutputChoice> =
	value?.arrayValue("outputs")?.mapNotNull { element ->
		val output = element as? JsonObject ?: return@mapNotNull null
		AudioOutputChoice(output.string("id") ?: return@mapNotNull null, output.string("label").orEmpty(), output.bool("available") ?: false)
	}.orEmpty()

fun parseAudioInputs(value: JsonObject?): List<AudioOutputChoice> =
	value?.arrayValue("inputs")?.mapNotNull { element ->
		val output = element as? JsonObject ?: return@mapNotNull null
		AudioOutputChoice(output.string("id") ?: return@mapNotNull null, output.string("label").orEmpty(), output.bool("available") ?: false)
	}.orEmpty()

data class UserSettingsDraft(
	val contextSize: String,
	val workspace: String,
	val memoryContextEnabled: Boolean,
	val memoryLimit: String,
	val memoryMinScore: String,
	val memoryMaxChars: String,
	val memoryTimeoutMs: String,
	val contextCompactionEnabled: Boolean = true,
	val contextCompactionModel: String = "",
	val contextCompactionReservePercent: String = "25",
	val contextCompactionKeepRecentTokens: String = "16000",
	val contextCompactionSummaryMaxTokens: String = "8000",
) {
	fun validationError(): String? {
		if (contextSize.toIntOrNull()?.let { it >= 0 } != true) return "Context size must be a whole number of zero or more"
		if (contextCompactionReservePercent.toIntOrNull()?.let { it in 5..50 } != true) {
			return "Context reserve must be between 5 and 50 percent"
		}
		if (contextCompactionKeepRecentTokens.toIntOrNull()?.let { it in 0..1_000_000 } != true) {
			return "Recent context must be between 0 and 1000000 tokens"
		}
		if (contextCompactionSummaryMaxTokens.toIntOrNull()?.let { it in 256..64_000 } != true) {
			return "Summary budget must be between 256 and 64000 tokens"
		}
		if (workspace.isBlank()) return "Workspace is required"
		if (memoryLimit.toIntOrNull()?.let { it >= 1 } != true) return "Memory result limit must be at least 1"
		if (memoryMinScore.toDoubleOrNull()?.let { it.isFinite() && it in 0.0..1.0 } != true) {
			return "Memory score must be between 0 and 1"
		}
		if (memoryMaxChars.toIntOrNull()?.let { it >= 200 } != true) return "Memory context must allow at least 200 characters"
		if (memoryTimeoutMs.toIntOrNull()?.let { it >= 100 } != true) return "Memory timeout must be at least 100 ms"
		return null
	}

	fun mutationPayload(): JsonObject {
		require(validationError() == null)
		return settingsMutation("user", buildJsonObject {
			put("contextSize", contextSize.toInt())
			put("workspace", workspace.trim())
			put("contextCompaction", buildJsonObject {
				put("enabled", contextCompactionEnabled)
				put("model", contextCompactionModel.trim())
				put("reservePercent", contextCompactionReservePercent.toInt())
				put("keepRecentTokens", contextCompactionKeepRecentTokens.toInt())
				put("summaryMaxTokens", contextCompactionSummaryMaxTokens.toInt())
			})
			put("memoryContext", buildJsonObject {
				put("enabled", memoryContextEnabled)
				put("limit", memoryLimit.toInt())
				put("minScore", memoryMinScore.toDouble())
				put("maxChars", memoryMaxChars.toInt())
				put("timeoutMs", memoryTimeoutMs.toInt())
			})
		})
	}
}

data class RuntimeSettingsDraft(
	val llmBaseUrl: String,
	val llmApiKey: String,
	val defaultModel: String,
	val urlSummarizerBaseUrl: String,
	val browserSearchBaseUrl: String,
	val activityHeartbeatMs: String,
	val soulUpdateEnabled: Boolean,
	val pipeEnabled: Boolean,
	val pipePort: String,
	val audioInputDevice: String = "",
	val audioOutputDevice: String = "",
	val audioAutoPlay: Boolean = true,
	val wakeEnabled: Boolean = false,
	val wakePhrase: String = "Clara",
	val wakeSessionId: String = "",
	val wakeThreshold: String = "0.1",
) {
	fun validationError(): String? {
		if (wakeEnabled && wakeSessionId.isBlank()) return "Select a voice chat before enabling wake listening"
		if (!Regex("[A-Za-z][A-Za-z ' :-]{0,63}").matches(wakePhrase.trim())) return "Wake phrase must use 1-64 English letters, spaces or punctuation"
		if (wakeThreshold.toDoubleOrNull()?.let { it.isFinite() && it in 0.1..0.9 } != true) return "Wake threshold must be 0.1-0.9"
		if (llmBaseUrl.isBlank()) return "LLM base URL is required"
		if (defaultModel.isBlank()) return "A default model is required"
		if (activityHeartbeatMs.toIntOrNull()?.let { it >= 100 } != true) return "Heartbeat must be at least 100 ms"
		if (pipePort.toIntOrNull()?.let { it in 1..65535 } != true) return "Pipe port must be between 1 and 65535"
		return null
	}

	fun mutationPayload(): JsonObject {
		require(validationError() == null)
		return settingsMutation("device", buildJsonObject {
			put("audioInputDevice", audioInputDevice)
			put("audioOutputDevice", audioOutputDevice)
			put("audioAutoPlay", audioAutoPlay)
			put("wakeWord", buildJsonObject {
				put("enabled", wakeEnabled); put("phrase", wakePhrase.trim())
				put("sessionId", wakeSessionId); put("threshold", wakeThreshold.toDouble())
			})
			put("llmBaseUrl", llmBaseUrl.trim())
			if (llmApiKey.isNotEmpty()) put("llmApiKey", llmApiKey)
			put("defaultModel", defaultModel.trim())
			put("urlSummarizerBaseUrl", urlSummarizerBaseUrl.trim())
			put("browserSearchBaseUrl", browserSearchBaseUrl.trim())
			put("activityHeartbeatMs", activityHeartbeatMs.toInt())
			put("soulUpdate", buildJsonObject { put("enabled", soulUpdateEnabled) })
			put("pipe", buildJsonObject {
				put("enabled", pipeEnabled)
				put("port", pipePort.toInt())
			})
		})
	}
}

fun parseClaraSettings(value: JsonObject?): ClaraSettings? {
	value ?: return null
	val preferences = value.objectValue("userPreferences") ?: return null
	val device = value.objectValue("device") ?: return null
	val memory = preferences.objectValue("memoryContext") ?: JsonObject(emptyMap())
	val compaction = preferences.objectValue("contextCompaction") ?: JsonObject(emptyMap())
	return ClaraSettings(
		user = UserSettings(
			contextSize = preferences.int("contextSize") ?: return null,
			workspace = preferences.string("workspace") ?: return null,
			memoryContext = MemoryContextSettings(
				enabled = memory.bool("enabled") ?: true,
				limit = memory.int("limit") ?: 5,
				minScore = (memory["minScore"] as? JsonPrimitive)?.doubleOrNull ?: 0.35,
				maxChars = memory.int("maxChars") ?: 1600,
				timeoutMs = memory.int("timeoutMs") ?: 1800,
			),
			contextCompaction = ContextCompactionSettings(
				enabled = compaction.bool("enabled") ?: true,
				model = compaction.string("model").orEmpty(),
				reservePercent = compaction.int("reservePercent") ?: 25,
				keepRecentTokens = compaction.int("keepRecentTokens") ?: 16_000,
				summaryMaxTokens = compaction.int("summaryMaxTokens") ?: 8_000,
			),
		),
		device = DeviceSettings(
			audioInputDevice = device.string("audioInputDevice").orEmpty(),
			audioOutputDevice = device.string("audioOutputDevice").orEmpty(),
			audioAutoPlay = device.bool("audioAutoPlay") ?: true,
			wakeEnabled = device.objectValue("wakeWord")?.bool("enabled") ?: false,
			wakePhrase = device.objectValue("wakeWord")?.string("phrase") ?: "Clara",
			wakeSessionId = device.objectValue("wakeWord")?.string("sessionId").orEmpty(),
			wakeThreshold = device.objectValue("wakeWord")?.get("threshold")?.let { (it as? JsonPrimitive)?.content } ?: "0.1",
			llmBaseUrl = device.string("llmBaseUrl").orEmpty(),
			llmApiKeyConfigured = device.bool("llmApiKeyConfigured") ?: false,
			defaultModel = device.string("defaultModel") ?: value.string("defaultModel").orEmpty(),
			urlSummarizerBaseUrl = device.string("urlSummarizerBaseUrl").orEmpty(),
			browserSearchBaseUrl = device.string("browserSearchBaseUrl").orEmpty(),
			activityHeartbeatMs = device.int("activityHeartbeatMs") ?: 1500,
			soulUpdateEnabled = device.objectValue("soulUpdate")?.bool("enabled") ?: true,
			pipeEnabled = device.objectValue("pipe")?.bool("enabled") ?: true,
			pipePort = device.objectValue("pipe")?.int("port") ?: 4100,
			mcpServers = parseMcpServers(device.arrayValue("mcpServers")),
			autonomy = parseAutonomy(device.objectValue("autonomy")),
			toolPermissions = device.objectValue("toolPermissions") ?: JsonObject(emptyMap()),
			toolIntentGuard = device.objectValue("toolIntentGuard") ?: JsonObject(emptyMap()),
			memoryStore = device.objectValue("memoryStore") ?: JsonObject(emptyMap()),
		),
	)
}

fun UserSettings.toDraft(): UserSettingsDraft =
	UserSettingsDraft(
		contextSize = contextSize.toString(),
		workspace = workspace,
		memoryContextEnabled = memoryContext.enabled,
		memoryLimit = memoryContext.limit.toString(),
		memoryMinScore = memoryContext.minScore.toString(),
		memoryMaxChars = memoryContext.maxChars.toString(),
		memoryTimeoutMs = memoryContext.timeoutMs.toString(),
		contextCompactionEnabled = contextCompaction.enabled,
		contextCompactionModel = contextCompaction.model,
		contextCompactionReservePercent = contextCompaction.reservePercent.toString(),
		contextCompactionKeepRecentTokens = contextCompaction.keepRecentTokens.toString(),
		contextCompactionSummaryMaxTokens = contextCompaction.summaryMaxTokens.toString(),
	)

fun DeviceSettings.toRuntimeDraft(): RuntimeSettingsDraft =
	RuntimeSettingsDraft(
		audioInputDevice = audioInputDevice,
		audioOutputDevice = audioOutputDevice,
		audioAutoPlay = audioAutoPlay,
		wakeEnabled = wakeEnabled, wakePhrase = wakePhrase, wakeSessionId = wakeSessionId, wakeThreshold = wakeThreshold,
		llmBaseUrl = llmBaseUrl,
		llmApiKey = "",
		defaultModel = defaultModel,
		urlSummarizerBaseUrl = urlSummarizerBaseUrl,
		browserSearchBaseUrl = browserSearchBaseUrl,
		activityHeartbeatMs = activityHeartbeatMs.toString(),
		soulUpdateEnabled = soulUpdateEnabled,
		pipeEnabled = pipeEnabled,
		pipePort = pipePort.toString(),
	)

private fun settingsMutation(scope: String, patch: JsonObject): JsonObject =
	buildJsonObject {
		put("scope", scope)
		put("patch", patch)
	}

private fun parseMcpServers(value: JsonArray?): List<McpServerSettings> =
	value?.mapNotNull { element ->
		val server = element as? JsonObject ?: return@mapNotNull null
		val name = server.string("name") ?: return@mapNotNull null
		val transport = server.string("transport") ?: if (server.string("url") != null) "http" else "stdio"
		McpServerSettings(
			name = name,
			title = server.string("title")?.ifBlank { null } ?: humanMcpTitle(name),
			description = server.string("description").orEmpty(),
			transport = transport,
			endpoint = server.string("url", "command").orEmpty(),
			args = server.arrayValue("args")?.mapNotNull { (it as? JsonPrimitive)?.content }.orEmpty(),
			headers = parseMcpVariables(server.objectValue("headers")),
			env = parseMcpVariables(server.objectValue("env")),
		)
	}.orEmpty()

internal fun humanMcpTitle(name: String): String =
	name.replace(Regex("[-_]+"), " ").split(' ').filter(String::isNotBlank).joinToString(" ") { word ->
		word.replaceFirstChar { character -> character.uppercase() }
	}

private fun parseMcpVariables(value: JsonObject?): List<McpVariable> =
	value?.mapNotNull { (key, raw) ->
		val primitive = raw as? JsonPrimitive ?: return@mapNotNull null
		if (key.endsWith("Configured") && primitive.content == "true") {
			McpVariable(key.removeSuffix("Configured"), "", true)
		} else {
			McpVariable(key, primitive.content, false)
		}
	}?.sortedBy { it.key.lowercase() }.orEmpty()

private fun parseAutonomy(value: JsonObject?): Map<String, AutonomyMomentSettings> =
	listOf("generic", "user").associateWith { kind ->
		val moment = value?.objectValue(kind)
		AutonomyMomentSettings(
			enabled = moment?.bool("enabled") ?: true,
			intervalMs = moment?.int("intervalMs") ?: if (kind == "generic") 1_800_000 else 300_000,
			minIdleMs = moment?.int("minIdleMs") ?: if (kind == "generic") 600_000 else 60_000,
		)
	}
