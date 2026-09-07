package clara.app.ui.screens

import clara.app.ui.model.arrayValue
import clara.app.ui.model.bool
import clara.app.ui.model.string
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

internal fun storedMemoryStoreDraft(draft: MemoryStoreDraft): String =
	buildJsonObject {
		put("userId", draft.userId)
		put("collectionName", draft.collectionName)
		put("vectorStoreProvider", draft.vectorStoreProvider)
		put("vectorStoreConfig", draft.vectorStoreConfig)
		put("embedderProvider", draft.embedderProvider)
		put("embeddingModel", draft.embeddingModel)
		put("embeddingBaseUrl", draft.embeddingBaseUrl)
		put("embeddingApiKey", draft.embeddingApiKey)
		put("embeddingApiKeyConfigured", draft.embeddingApiKeyConfigured)
		put("embeddingDims", draft.embeddingDims)
		put("llmProvider", draft.llmProvider)
		put("llmModel", draft.llmModel)
		put("llmBaseUrl", draft.llmBaseUrl)
		put("llmApiKey", draft.llmApiKey)
		put("llmApiKeyConfigured", draft.llmApiKeyConfigured)
		put("disableHistory", draft.disableHistory)
		put("infer", draft.infer)
		put("duplicateThreshold", draft.duplicateThreshold)
	}.toString()

internal fun parseStoredMemoryStoreDraft(value: String?): MemoryStoreDraft? =
	runCatching {
		if (value == null) return null
		val row = Json.parseToJsonElement(value) as JsonObject
		MemoryStoreDraft(
			userId = row.string("userId") ?: return null,
			collectionName = row.string("collectionName") ?: return null,
			vectorStoreProvider = row.string("vectorStoreProvider") ?: return null,
			vectorStoreConfig = row.string("vectorStoreConfig") ?: return null,
			embedderProvider = row.string("embedderProvider") ?: return null,
			embeddingModel = row.string("embeddingModel") ?: return null,
			embeddingBaseUrl = row.string("embeddingBaseUrl") ?: return null,
			embeddingApiKey = row.string("embeddingApiKey") ?: return null,
			embeddingApiKeyConfigured = row.bool("embeddingApiKeyConfigured") ?: return null,
			embeddingDims = row.string("embeddingDims") ?: return null,
			llmProvider = row.string("llmProvider") ?: return null,
			llmModel = row.string("llmModel") ?: return null,
			llmBaseUrl = row.string("llmBaseUrl") ?: return null,
			llmApiKey = row.string("llmApiKey") ?: return null,
			llmApiKeyConfigured = row.bool("llmApiKeyConfigured") ?: return null,
			disableHistory = row.bool("disableHistory") ?: return null,
			infer = row.bool("infer") ?: return null,
			duplicateThreshold = row.string("duplicateThreshold") ?: return null,
		)
	}.getOrNull()

internal fun storedMcpServerDraft(draft: McpServerDraft): String =
	buildJsonObject {
		draft.originalName?.let { put("originalName", it) }
		put("name", draft.name)
		put("title", draft.title)
		put("description", draft.description)
		put("transport", draft.transport)
		put("endpoint", draft.endpoint)
		put("args", draft.args)
		put("headers", storedMcpVariables(draft.headers))
		put("env", storedMcpVariables(draft.env))
	}.toString()

internal fun parseStoredMcpServerDraft(value: String?): McpServerDraft? =
	runCatching {
		if (value == null) return null
		val row = Json.parseToJsonElement(value) as JsonObject
		McpServerDraft(
			originalName = row.string("originalName"),
			name = row.string("name") ?: return null,
			title = row.string("title") ?: "",
			description = row.string("description") ?: "",
			transport = row.string("transport") ?: return null,
			endpoint = row.string("endpoint") ?: return null,
			args = row.string("args") ?: return null,
			headers = (row.arrayValue("headers") ?: return null).mapNotNull(::parseStoredMcpVariable),
			env = (row.arrayValue("env") ?: return null).mapNotNull(::parseStoredMcpVariable),
		)
	}.getOrNull()

private fun storedMcpVariables(variables: List<McpVariableDraft>) =
	buildJsonArray {
		variables.forEach { variable ->
			add(buildJsonObject {
				variable.originalKey?.let { put("originalKey", it) }
				put("key", variable.key)
				put("value", variable.value)
				put("configured", variable.configured)
				put("removed", variable.removed)
			})
		}
	}

private fun parseStoredMcpVariable(value: JsonElement): McpVariableDraft? {
	val row = value as? JsonObject ?: return null
	return McpVariableDraft(
		originalKey = row.string("originalKey"),
		key = row.string("key") ?: return null,
		value = row.string("value") ?: return null,
		configured = row.bool("configured") ?: return null,
		removed = row.bool("removed") ?: return null,
	)
}
