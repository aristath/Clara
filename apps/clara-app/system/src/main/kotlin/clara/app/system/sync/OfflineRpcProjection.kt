package clara.app.system.sync

import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive

internal fun operationsProjectingRpc(method: String): Set<String> =
	when (method) {
		"settings.get" -> setOf("settings.update")
		"profile.get" -> setOf("profile.update")
		else -> emptySet()
	}

internal fun rpcRefreshAfterWrite(operation: String): String? =
	when (operation) {
		"settings.update" -> "settings.get"
		"profile.update" -> "profile.get"
		else -> null
	}

/** Apply durable queued writes over a cached RPC snapshot after process death or offline startup. */
internal fun projectOfflineRpc(
	method: String,
	canonical: JsonElement,
	queued: List<OfflineQueuedMutation>,
): JsonElement =
	when (method) {
		"settings.get" -> projectSettings(canonical as? JsonObject ?: return canonical, queued)
		"profile.get" -> projectProfile(canonical as? JsonObject ?: return canonical, queued)
		else -> canonical
	}

private fun projectSettings(
	canonical: JsonObject,
	queued: List<OfflineQueuedMutation>,
): JsonObject {
	var result = canonical
	for (change in queued) {
		if (change.operation != "settings.update") continue
		val scope = change.payload.string("scope") ?: continue
		val patch = change.payload["patch"] as? JsonObject ?: continue
		val targetKey = if (scope == "user") "userPreferences" else if (scope == "device") "device" else continue
		val target = result[targetKey] as? JsonObject ?: JsonObject(emptyMap())
		val safePatch = if (scope == "device") redactSecrets(patch) as JsonObject else patch
		var projected = mergeObjects(target, safePatch)
		if (scope == "device") {
			val mcp = change.payload["mcp"] as? JsonObject
			if (mcp != null) projected = applyMcpMutation(projected, mcp)
		}
		result = JsonObject(result + (targetKey to projected))
	}
	return result
}

private fun projectProfile(
	canonical: JsonObject,
	queued: List<OfflineQueuedMutation>,
): JsonObject {
	val values = canonical.toMutableMap()
	for (change in queued) {
		if (change.operation != "profile.update") continue
		change.payload["label"]?.let { label -> if (label is JsonPrimitive && label.isString) values["label"] = label }
		val pin = change.payload.string("pin")
		if (!pin.isNullOrEmpty()) values["pinConfigured"] = JsonPrimitive(true)
	}
	return JsonObject(values)
}

private fun mergeObjects(
	base: JsonObject,
	patch: JsonObject,
): JsonObject {
	val values = base.toMutableMap()
	for ((key, value) in patch) {
		val current = values[key]
		values[key] =
			if (current is JsonObject && value is JsonObject) mergeObjects(current, value) else value
	}
	return JsonObject(values)
}

private fun redactSecrets(
	value: JsonElement,
	path: String = "",
): JsonElement {
	if (value is JsonArray) return JsonArray(value.map { redactSecrets(it, path) })
	if (value !is JsonObject) return value
	val output = linkedMapOf<String, JsonElement>()
	for ((key, child) in value) {
		val childPath = if (path.isEmpty()) key else "$path.$key"
		if (SECRET_KEY.containsMatchIn(childPath)) {
			val configured = (child as? JsonPrimitive)?.takeIf(JsonPrimitive::isString)?.content?.isNotEmpty() == true || child !is JsonNull
			output["${key}Configured"] = JsonPrimitive(configured)
		} else {
			output[key] = redactSecrets(child, childPath)
		}
	}
	return JsonObject(output)
}

private fun applyMcpMutation(
	device: JsonObject,
	mutation: JsonObject,
): JsonObject {
	val servers = (device["mcpServers"] as? JsonArray)?.mapNotNull { it as? JsonObject }?.toMutableList() ?: mutableListOf()
	when (mutation.string("action")) {
		"delete" -> {
			val name = mutation.string("name") ?: return device
			servers.removeAll { it.string("name") == name }
		}
		"upsert" -> {
			val patch = mutation["server"] as? JsonObject ?: return device
			val name = patch.string("name") ?: return device
			val originalName = mutation.string("originalName") ?: name
			val index = servers.indexOfFirst { it.string("name") == originalName }
			val current = servers.getOrNull(index) ?: JsonObject(emptyMap())
			val transport = patch.string("transport") ?: current.string("transport") ?: if (patch["url"] != null) "http" else "stdio"
			val values = mergeObjects(current, redactSecrets(patch) as JsonObject).toMutableMap()
			values["name"] = JsonPrimitive(name)
			values["transport"] = JsonPrimitive(transport)
			if (transport == "stdio") {
				values.remove("url")
				values.remove("headers")
				values["env"] = mergeMcpVariables(current["env"] as? JsonObject, patch["env"] as? JsonObject, mutation["removeEnv"] as? JsonArray)
			} else {
				values.remove("command")
				values.remove("args")
				values.remove("env")
				values["headers"] = mergeMcpVariables(current["headers"] as? JsonObject, patch["headers"] as? JsonObject, mutation["removeHeaders"] as? JsonArray)
			}
			val next = JsonObject(values)
			if (index < 0) servers += next else servers[index] = next
		}
		else -> return device
	}
	return JsonObject(device + ("mcpServers" to JsonArray(servers)))
}

private fun mergeMcpVariables(
	current: JsonObject?,
	patch: JsonObject?,
	remove: JsonArray?,
): JsonObject {
	val values = current?.toMutableMap() ?: mutableMapOf()
	for ((key, value) in patch.orEmpty()) {
		values.remove(key)
		values.remove("${key}Configured")
		if (SECRET_KEY.containsMatchIn(key)) values["${key}Configured"] = JsonPrimitive(true) else values[key] = value
	}
	for (element in remove.orEmpty()) {
		val key = (element as? JsonPrimitive)?.takeIf(JsonPrimitive::isString)?.content ?: continue
		values.remove(key)
		values.remove("${key}Configured")
	}
	return JsonObject(values)
}

private fun JsonObject.string(key: String): String? =
	(this[key] as? JsonPrimitive)?.takeIf(JsonPrimitive::isString)?.content

private fun JsonObject?.orEmpty(): JsonObject = this ?: JsonObject(emptyMap())

private fun JsonArray?.orEmpty(): JsonArray = this ?: JsonArray(emptyList())

private val SECRET_KEY = Regex("api.?key|token|secret|password|authorization|cookie", RegexOption.IGNORE_CASE)
