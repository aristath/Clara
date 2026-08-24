package clara.app.ui.screens

import clara.app.ui.model.arrayValue
import clara.app.ui.model.int
import clara.app.ui.model.long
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

data class MemoryItem(
	val id: String,
	val content: String,
	val tags: List<String>,
	val metadata: JsonObject,
	val createdAt: Long?,
	val updatedAt: Long?,
	val lastSeenAt: Long?,
	val salience: Double?,
	val version: Int?,
)

data class MemoryPage(
	val items: List<MemoryItem>,
	val total: Int,
	val source: String,
)

data class MemoryStats(
	val total: Int,
	val recent: Int,
	val averageSalience: String,
	val backend: String,
)

data class MemoryDraft(
	val content: String = "",
	val tags: String = "",
	val metadata: String = "{}",
) {
	fun validationError(): String? {
		if (content.isBlank()) return "Memory content is required"
		val parsed = runCatching { Json.parseToJsonElement(metadata.ifBlank { "{}" }) }.getOrNull()
		if (parsed !is JsonObject) return "Metadata must be a JSON object"
		return null
	}

	fun payload(id: String? = null): JsonObject {
		require(validationError() == null)
		return buildJsonObject {
			if (id != null) put("id", id)
			put("content", content.trim())
			put("tags", buildJsonArray { parsedTags().forEach { tag -> add(JsonPrimitive(tag)) } })
			put("metadata", Json.parseToJsonElement(metadata.ifBlank { "{}" }) as JsonObject)
		}
	}

	fun parsedTags(): List<String> =
		tags.split(',').map(String::trim).filter(String::isNotEmpty).distinct()
}

fun parseMemoryPage(value: JsonObject?): MemoryPage? {
	value ?: return null
	return MemoryPage(
		items = value.arrayValue("items")?.mapNotNull { parseMemoryItem(it as? JsonObject) }.orEmpty(),
		total = value.int("total") ?: return null,
		source = value.string("source") ?: "memory",
	)
}

fun parseMemoryItem(value: JsonObject?): MemoryItem? {
	value ?: return null
	return MemoryItem(
		id = value.string("id") ?: return null,
		content = value.string("content") ?: return null,
		tags = parseMemoryTags(value["tags"]),
		metadata = value.objectValue("metadata") ?: JsonObject(emptyMap()),
		createdAt = value.long("created_at", "createdAt"),
		updatedAt = value.long("updated_at", "updatedAt"),
		lastSeenAt = value.long("last_seen_at", "lastSeenAt"),
		salience = (value["salience"] as? JsonPrimitive)?.doubleOrNull,
		version = value.int("version"),
	)
}

fun parseMemoryStats(value: JsonObject?): MemoryStats? {
	value ?: return null
	return MemoryStats(
		total = value.int("totalMemories") ?: 0,
		recent = value.int("recentMemories") ?: 0,
		averageSalience = value.string("avgSalience") ?: "—",
		backend = value.string("backend", "source") ?: "memory",
	)
}

fun memoryPageCount(total: Int, pageSize: Int): Int =
	if (total <= 0 || pageSize <= 0) 1 else (total + pageSize - 1) / pageSize

private fun parseMemoryTags(value: kotlinx.serialization.json.JsonElement?): List<String> =
	when (value) {
		is JsonArray -> value.mapNotNull { (it as? JsonPrimitive)?.content }.filter(String::isNotBlank)
		is JsonPrimitive -> value.content.split(',').map(String::trim).filter(String::isNotBlank)
		else -> emptyList()
	}
