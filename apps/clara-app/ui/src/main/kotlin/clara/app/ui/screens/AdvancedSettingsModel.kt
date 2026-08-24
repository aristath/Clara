package clara.app.ui.screens

import clara.app.ui.model.arrayValue
import clara.app.ui.model.bool
import clara.app.ui.model.int
import clara.app.ui.model.objectValue
import clara.app.ui.model.string
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.doubleOrNull
import kotlinx.serialization.json.put

data class AutomationDraft(
	val genericEnabled: Boolean,
	val genericIntervalMs: String,
	val genericMinIdleMs: String,
	val userEnabled: Boolean,
	val userIntervalMs: String,
	val userMinIdleMs: String,
	val intentGuardEnabled: Boolean,
	val preTurnPhrases: String,
	val postTurnPhrases: String,
) {
	fun validationError(): String? {
		for ((label, raw) in listOf(
			"Generic interval" to genericIntervalMs,
			"User interval" to userIntervalMs,
		)) {
			if (raw.toLongOrNull()?.let { it >= 1_000 } != true) return "$label must be at least 1000 ms"
		}
		for ((label, raw) in listOf(
			"Generic idle time" to genericMinIdleMs,
			"User idle time" to userMinIdleMs,
		)) {
			if (raw.toLongOrNull()?.let { it >= 0 } != true) return "$label must be zero or more"
		}
		return null
	}

	fun mutationPayload(): JsonObject {
		require(validationError() == null)
		return advancedSettingsMutation(buildJsonObject {
			put("autonomy", buildJsonObject {
				put("generic", autonomyMoment(genericEnabled, genericIntervalMs, genericMinIdleMs))
				put("user", autonomyMoment(userEnabled, userIntervalMs, userMinIdleMs))
			})
			put("toolIntentGuard", buildJsonObject {
				put("enabled", intentGuardEnabled)
				put("preTurnPhrases", phraseArray(preTurnPhrases))
				put("postTurnPhrases", phraseArray(postTurnPhrases))
			})
		})
	}
}

data class MemoryStoreDraft(
	val userId: String,
	val collectionName: String,
	val vectorStoreProvider: String,
	val vectorStoreConfig: String,
	val embedderProvider: String,
	val embeddingModel: String,
	val embeddingBaseUrl: String,
	val embeddingApiKey: String,
	val embeddingApiKeyConfigured: Boolean,
	val embeddingDims: String,
	val llmProvider: String,
	val llmModel: String,
	val llmBaseUrl: String,
	val llmApiKey: String,
	val llmApiKeyConfigured: Boolean,
	val disableHistory: Boolean,
	val infer: Boolean,
	val duplicateThreshold: String,
) {
	fun validationError(): String? {
		if (userId.isBlank()) return "Memory user ID is required"
		if (collectionName.isBlank()) return "Memory collection is required"
		if (vectorStoreProvider.isBlank()) return "Vector store provider is required"
		if (parsedVectorConfig() == null) return "Vector store config must be a JSON object"
		if (embeddingDims.toIntOrNull()?.let { it >= 1 } != true) return "Embedding dimensions must be at least 1"
		if (duplicateThreshold.toDoubleOrNull()?.let { it.isFinite() && it in 0.0..1.0 } != true) {
			return "Duplicate threshold must be between 0 and 1"
		}
		return null
	}

	fun mutationPayload(): JsonObject {
		require(validationError() == null)
		return advancedSettingsMutation(buildJsonObject {
			put("memoryStore", buildJsonObject {
				put("mem0", buildJsonObject {
					put("userId", userId.trim())
					put("collectionName", collectionName.trim())
					put("vectorStoreProvider", vectorStoreProvider.trim())
					put("vectorStoreConfig", parsedVectorConfig()!!)
					put("embedderProvider", embedderProvider.trim())
					put("embeddingModel", embeddingModel.trim())
					put("embeddingBaseUrl", embeddingBaseUrl.trim())
					if (embeddingApiKey.isNotEmpty()) put("embeddingApiKey", embeddingApiKey)
					put("embeddingDims", embeddingDims.toInt())
					put("llmProvider", llmProvider.trim())
					put("llmModel", llmModel.trim())
					put("llmBaseUrl", llmBaseUrl.trim())
					if (llmApiKey.isNotEmpty()) put("llmApiKey", llmApiKey)
					put("disableHistory", disableHistory)
					put("infer", infer)
					put("duplicateThreshold", duplicateThreshold.toDouble())
				})
			})
		})
	}

	private fun parsedVectorConfig(): JsonObject? =
		runCatching { Json.parseToJsonElement(vectorStoreConfig.ifBlank { "{}" }) as? JsonObject }.getOrNull()
}

data class ToolCatalogEntry(
	val name: String,
	val description: String,
	val category: String,
	val source: String,
	val serverName: String?,
)

data class ToolPermissionsDraft(
	val defaults: Map<String, String>,
	val overrides: Map<String, Map<String, String>>,
) {
	fun permission(profile: String, tool: String): String = overrides[profile]?.get(tool) ?: defaults[profile] ?: "allow"

	fun withDefault(profile: String, value: String): ToolPermissionsDraft {
		require(value == "allow" || value == "deny")
		return copy(defaults = defaults + (profile to value))
	}

	fun withPermission(profile: String, tool: String, value: String?): ToolPermissionsDraft {
		require(value == null || value == "allow" || value == "deny")
		val profileTools = overrides[profile].orEmpty().toMutableMap()
		if (value == null) profileTools.remove(tool) else profileTools[tool] = value
		return copy(overrides = overrides + (profile to profileTools))
	}

	fun mutationPayload(): JsonObject = advancedSettingsMutation(buildJsonObject {
		put("toolPermissions", buildJsonObject {
			put("profiles", buildJsonObject {
				for (profile in listOf("chat", "autonomy")) {
					put(profile, buildJsonObject {
						put("default", defaults[profile] ?: "allow")
						put("tools", buildJsonObject {
							overrides[profile].orEmpty().toSortedMap().forEach { (tool, value) -> put(tool, value) }
						})
					})
				}
			})
		})
	})
}

fun DeviceSettings.toAutomationDraft(): AutomationDraft {
	val generic = autonomy.getValue("generic")
	val user = autonomy.getValue("user")
	val guard = toolIntentGuard
	return AutomationDraft(
		genericEnabled = generic.enabled,
		genericIntervalMs = generic.intervalMs.toString(),
		genericMinIdleMs = generic.minIdleMs.toString(),
		userEnabled = user.enabled,
		userIntervalMs = user.intervalMs.toString(),
		userMinIdleMs = user.minIdleMs.toString(),
		intentGuardEnabled = guard.bool("enabled") ?: true,
		preTurnPhrases = guard.arrayValue("preTurnPhrases").asLines(),
		postTurnPhrases = guard.arrayValue("postTurnPhrases").asLines(),
	)
}

fun DeviceSettings.toMemoryStoreDraft(): MemoryStoreDraft {
	val mem0 = memoryStore.objectValue("mem0") ?: JsonObject(emptyMap())
	return MemoryStoreDraft(
		userId = mem0.string("userId") ?: "user-1",
		collectionName = mem0.string("collectionName") ?: "clara_memories",
		vectorStoreProvider = mem0.string("vectorStoreProvider") ?: "pgvector",
		vectorStoreConfig = prettyJson(mem0.objectValue("vectorStoreConfig") ?: JsonObject(emptyMap())),
		embedderProvider = mem0.string("embedderProvider").orEmpty(),
		embeddingModel = mem0.string("embeddingModel") ?: "ibm-granite/granite-embedding-311m-multilingual-r2",
		embeddingBaseUrl = mem0.string("embeddingBaseUrl").orEmpty(),
		embeddingApiKey = "",
		embeddingApiKeyConfigured = mem0.bool("embeddingApiKeyConfigured") ?: false,
		embeddingDims = (mem0.int("embeddingDims") ?: 768).toString(),
		llmProvider = mem0.string("llmProvider").orEmpty(),
		llmModel = mem0.string("llmModel").orEmpty(),
		llmBaseUrl = mem0.string("llmBaseUrl").orEmpty(),
		llmApiKey = "",
		llmApiKeyConfigured = mem0.bool("llmApiKeyConfigured") ?: false,
		disableHistory = mem0.bool("disableHistory") ?: true,
		infer = mem0.bool("infer") ?: false,
		duplicateThreshold = ((mem0["duplicateThreshold"] as? JsonPrimitive)?.doubleOrNull ?: 0.96).toString(),
	)
}

fun DeviceSettings.toToolPermissionsDraft(): ToolPermissionsDraft {
	val profiles = toolPermissions.objectValue("profiles") ?: JsonObject(emptyMap())
	val defaults = mutableMapOf<String, String>()
	val overrides = mutableMapOf<String, Map<String, String>>()
	for (profile in listOf("chat", "autonomy")) {
		val source = profiles.objectValue(profile) ?: JsonObject(emptyMap())
		defaults[profile] = source.string("default")?.takeIf { it == "allow" || it == "deny" } ?: "allow"
		overrides[profile] = source.objectValue("tools")?.entries?.mapNotNull { (tool, raw) ->
			(raw as? JsonPrimitive)?.content?.takeIf { it == "allow" || it == "deny" }?.let { tool to it }
		}?.toMap().orEmpty()
	}
	return ToolPermissionsDraft(defaults, overrides)
}

fun parseToolCatalog(value: JsonObject?): List<ToolCatalogEntry> =
	value?.arrayValue("tools")?.mapNotNull { element ->
		val tool = element as? JsonObject ?: return@mapNotNull null
		ToolCatalogEntry(
			name = tool.string("name") ?: return@mapNotNull null,
			description = tool.string("description").orEmpty(),
			category = tool.string("category") ?: "Other",
			source = tool.string("source") ?: "builtin",
			serverName = tool.string("serverName"),
		)
	}.orEmpty()

private fun autonomyMoment(enabled: Boolean, intervalMs: String, minIdleMs: String): JsonObject =
	buildJsonObject {
		put("enabled", enabled)
		put("intervalMs", intervalMs.toLong())
		put("minIdleMs", minIdleMs.toLong())
	}

private fun phraseArray(value: String): JsonArray =
	buildJsonArray {
		value.lineSequence().map(String::trim).filter(String::isNotEmpty).distinctBy(String::lowercase).forEach { add(JsonPrimitive(it)) }
	}

private fun JsonArray?.asLines(): String =
	this?.mapNotNull { (it as? JsonPrimitive)?.content }?.joinToString("\n").orEmpty()

private fun advancedSettingsMutation(patch: JsonObject): JsonObject =
	buildJsonObject {
		put("scope", "device")
		put("patch", patch)
	}

private fun prettyJson(value: JsonObject): String = Json { prettyPrint = true }.encodeToString(JsonObject.serializer(), value)
