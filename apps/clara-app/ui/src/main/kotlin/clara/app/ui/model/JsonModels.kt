package clara.app.ui.model

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.longOrNull

private val json = Json { ignoreUnknownKeys = true }

fun JsonObject.string(vararg keys: String): String? =
	keys.firstNotNullOfOrNull { key -> (this[key] as? JsonPrimitive)?.contentOrNull }

fun JsonObject.long(vararg keys: String): Long? =
	keys.firstNotNullOfOrNull { key -> (this[key] as? JsonPrimitive)?.longOrNull }

fun JsonObject.int(vararg keys: String): Int? =
	keys.firstNotNullOfOrNull { key -> (this[key] as? JsonPrimitive)?.intOrNull }

fun JsonObject.bool(vararg keys: String): Boolean? =
	keys.firstNotNullOfOrNull { key ->
		(this[key] as? JsonPrimitive)?.let { value -> value.booleanOrNull ?: value.intOrNull?.let { it != 0 } }
	}

fun JsonObject.objectValue(vararg keys: String): JsonObject? =
	keys.firstNotNullOfOrNull { key ->
		when (val value = this[key]) {
			is JsonObject -> value
			is JsonPrimitive -> runCatching { json.parseToJsonElement(value.content) as? JsonObject }.getOrNull()
			else -> null
		}
	}

fun JsonObject.arrayValue(vararg keys: String): JsonArray? =
	keys.firstNotNullOfOrNull { key ->
		when (val value = this[key]) {
			is JsonArray -> value
			is JsonPrimitive -> runCatching { json.parseToJsonElement(value.content) as? JsonArray }.getOrNull()
			else -> null
		}
	}

fun JsonElement?.displayValue(): String =
	when (this) {
		null, JsonNull -> "—"
		is JsonPrimitive -> content
		else -> toString()
	}
