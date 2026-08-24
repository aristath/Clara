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
)

internal fun storedBasicSettingsDrafts(drafts: BasicSettingsDrafts): String =
	buildJsonObject {
		drafts.runtime?.let { runtime ->
			put("runtime", buildJsonObject {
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
	}.toString()

internal fun parseStoredBasicSettingsDrafts(value: String?): BasicSettingsDrafts? =
	runCatching {
		if (value == null) return null
		val row = Json.parseToJsonElement(value) as JsonObject
		BasicSettingsDrafts(
			runtime = row.objectValue("runtime")?.toRuntimeDraft(),
			user = row.objectValue("user")?.toUserDraft(),
			automation = row.objectValue("automation")?.toAutomationDraft(),
		).takeUnless { it.runtime == null && it.user == null && it.automation == null }
	}.getOrNull()

private fun JsonObject.toRuntimeDraft(): RuntimeSettingsDraft? {
	return RuntimeSettingsDraft(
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
