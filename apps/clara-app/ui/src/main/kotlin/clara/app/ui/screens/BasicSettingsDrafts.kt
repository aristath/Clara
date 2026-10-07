package clara.app.ui.screens

import clara.app.ui.model.bool
import clara.app.ui.model.objectValue
import clara.app.ui.model.string
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

internal data class BasicSettingsDrafts(
	val runtime: RuntimeSettingsDraft? = null,
	val user: UserSettingsDraft? = null,
	val automation: AutomationDraft? = null,
	val toolPermissions: ToolPermissionsDraft? = null,
)

internal fun storedBasicSettingsDrafts(drafts: BasicSettingsDrafts): String =
	buildJsonObject {
		drafts.runtime?.let { runtime ->
			put("runtime", buildJsonObject {
				put("audioInputDevice", runtime.audioInputDevice)
				put("audioOutputDevice", runtime.audioOutputDevice)
				put("audioAutoPlay", runtime.audioAutoPlay)
				put("wakeEnabled", runtime.wakeEnabled); put("wakePhrase", runtime.wakePhrase)
				put("wakeSessionId", runtime.wakeSessionId); put("wakeThreshold", runtime.wakeThreshold)
				put("llmBaseUrl", runtime.llmBaseUrl)
				put("defaultModel", runtime.defaultModel)
				put("urlSummarizerBaseUrl", runtime.urlSummarizerBaseUrl)
				put("browserSearchBaseUrl", runtime.browserSearchBaseUrl)
				put("activityHeartbeatMs", runtime.activityHeartbeatMs)
				put("soulUpdateEnabled", runtime.soulUpdateEnabled)
				put("pipeEnabled", runtime.pipeEnabled)
				put("pipePort", runtime.pipePort)
			})
		}
		drafts.user?.let { user ->
			put("user", buildJsonObject {
				put("contextSize", user.contextSize)
				put("contextCompactionEnabled", user.contextCompactionEnabled)
				put("contextCompactionModel", user.contextCompactionModel)
				put("contextCompactionReservePercent", user.contextCompactionReservePercent)
				put("contextCompactionKeepRecentTokens", user.contextCompactionKeepRecentTokens)
				put("contextCompactionSummaryMaxTokens", user.contextCompactionSummaryMaxTokens)
				put("workspace", user.workspace)
				put("memoryContextEnabled", user.memoryContextEnabled)
				put("memoryLimit", user.memoryLimit)
				put("memoryMinScore", user.memoryMinScore)
				put("memoryMaxChars", user.memoryMaxChars)
				put("memoryTimeoutMs", user.memoryTimeoutMs)
			})
		}
		drafts.automation?.let { automation ->
			put("automation", buildJsonObject {
				put("genericEnabled", automation.genericEnabled)
				put("genericIntervalMs", automation.genericIntervalMs)
				put("genericMinIdleMs", automation.genericMinIdleMs)
				put("userEnabled", automation.userEnabled)
				put("userIntervalMs", automation.userIntervalMs)
				put("userMinIdleMs", automation.userMinIdleMs)
				put("intentGuardEnabled", automation.intentGuardEnabled)
				put("preTurnPhrases", automation.preTurnPhrases)
				put("postTurnPhrases", automation.postTurnPhrases)
			})
		}
		drafts.toolPermissions?.let { permissions ->
			put("toolPermissions", buildJsonObject {
				put("defaults", buildJsonObject {
					permissions.defaults.toSortedMap().forEach { (profile, value) -> put(profile, value) }
				})
				put("overrides", buildJsonObject {
					permissions.overrides.toSortedMap().forEach { (profile, tools) ->
						put(profile, buildJsonObject {
							tools.toSortedMap().forEach { (tool, value) -> put(tool, value) }
						})
					}
				})
			})
		}
	}.toString()

internal fun parseStoredBasicSettingsDrafts(value: String?): BasicSettingsDrafts? =
	runCatching {
		if (value == null) return null
		val row = Json.parseToJsonElement(value) as JsonObject
		BasicSettingsDrafts(
			runtime = row.objectValue("runtime")?.toRuntimeDraft(),
			user = row.objectValue("user")?.toUserDraft(),
			automation = row.objectValue("automation")?.toAutomationDraft(),
			toolPermissions = row.objectValue("toolPermissions")?.toToolPermissionsDraft(),
		).takeUnless { it.runtime == null && it.user == null && it.automation == null && it.toolPermissions == null }
	}.getOrNull()

private fun JsonObject.toRuntimeDraft(): RuntimeSettingsDraft? {
	return RuntimeSettingsDraft(
		audioInputDevice = string("audioInputDevice").orEmpty(),
		audioOutputDevice = string("audioOutputDevice").orEmpty(),
		audioAutoPlay = bool("audioAutoPlay") ?: true,
		wakeEnabled = bool("wakeEnabled") ?: false, wakePhrase = string("wakePhrase") ?: "Clara",
		wakeSessionId = string("wakeSessionId").orEmpty(), wakeThreshold = string("wakeThreshold") ?: "0.1",
		llmBaseUrl = string("llmBaseUrl") ?: return null,
		llmApiKey = "",
		defaultModel = string("defaultModel") ?: return null,
		urlSummarizerBaseUrl = string("urlSummarizerBaseUrl") ?: return null,
		browserSearchBaseUrl = string("browserSearchBaseUrl") ?: return null,
		activityHeartbeatMs = string("activityHeartbeatMs") ?: return null,
		soulUpdateEnabled = bool("soulUpdateEnabled") ?: return null,
		pipeEnabled = bool("pipeEnabled") ?: return null,
		pipePort = string("pipePort") ?: return null,
	)
}

private fun JsonObject.toUserDraft(): UserSettingsDraft? {
	return UserSettingsDraft(
		contextSize = string("contextSize") ?: return null,
		contextCompactionEnabled = bool("contextCompactionEnabled") ?: true,
		contextCompactionModel = string("contextCompactionModel") ?: "",
		contextCompactionReservePercent = string("contextCompactionReservePercent") ?: "25",
		contextCompactionKeepRecentTokens = string("contextCompactionKeepRecentTokens") ?: "16000",
		contextCompactionSummaryMaxTokens = string("contextCompactionSummaryMaxTokens") ?: "8000",
		workspace = string("workspace") ?: return null,
		memoryContextEnabled = bool("memoryContextEnabled") ?: return null,
		memoryLimit = string("memoryLimit") ?: return null,
		memoryMinScore = string("memoryMinScore") ?: return null,
		memoryMaxChars = string("memoryMaxChars") ?: return null,
		memoryTimeoutMs = string("memoryTimeoutMs") ?: return null,
	)
}

private fun JsonObject.toAutomationDraft(): AutomationDraft? {
	return AutomationDraft(
		genericEnabled = bool("genericEnabled") ?: return null,
		genericIntervalMs = string("genericIntervalMs") ?: return null,
		genericMinIdleMs = string("genericMinIdleMs") ?: return null,
		userEnabled = bool("userEnabled") ?: return null,
		userIntervalMs = string("userIntervalMs") ?: return null,
		userMinIdleMs = string("userMinIdleMs") ?: return null,
		intentGuardEnabled = bool("intentGuardEnabled") ?: return null,
		preTurnPhrases = string("preTurnPhrases") ?: return null,
		postTurnPhrases = string("postTurnPhrases") ?: return null,
	)
}

private fun JsonObject.toToolPermissionsDraft(): ToolPermissionsDraft? {
	val storedDefaults = objectValue("defaults") ?: return null
	val defaults =
		listOf("chat", "autonomy").associateWith { profile ->
			storedDefaults.string(profile)?.takeIf { it == "allow" || it == "deny" } ?: return null
		}
	val storedOverrides = objectValue("overrides") ?: return null
	val overrides =
		listOf("chat", "autonomy").associateWith { profile ->
			storedOverrides.objectValue(profile)?.entries?.mapNotNull { (tool, raw) ->
				(raw as? kotlinx.serialization.json.JsonPrimitive)?.content
					?.takeIf { it == "allow" || it == "deny" }
					?.let { tool to it }
			}.orEmpty().toMap()
		}
	return ToolPermissionsDraft(defaults, overrides)
}
