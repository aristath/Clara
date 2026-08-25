package clara.app.ui.screens

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement

private val PrettyToolJson = Json { prettyPrint = true }

internal fun formatToolDetail(raw: String): String {
	val detail = raw.trim()
	if (detail.isEmpty()) return ""
	return runCatching {
		val element = Json.parseToJsonElement(detail)
		PrettyToolJson.encodeToString(JsonElement.serializer(), element)
	}.getOrDefault(detail)
}
