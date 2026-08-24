package clara.app.ui.screens

import clara.app.ui.model.bool
import clara.app.ui.model.string
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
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
