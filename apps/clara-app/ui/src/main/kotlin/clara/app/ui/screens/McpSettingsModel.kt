package clara.app.ui.screens

import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

internal const val MCP_SERVER_TITLE_MAX_LENGTH = 120
internal const val MCP_SERVER_DESCRIPTION_MAX_LENGTH = 500

data class McpVariableDraft(
	val originalKey: String? = null,
	val key: String = "",
	val value: String = "",
	val configured: Boolean = false,
	val removed: Boolean = false,
)

data class McpServerDraft(
	val originalName: String? = null,
	val name: String = "",
	val title: String = "",
	val description: String = "",
	val transport: String = "http",
	val endpoint: String = "",
	val args: String = "",
	val headers: List<McpVariableDraft> = emptyList(),
	val env: List<McpVariableDraft> = emptyList(),
) {
	fun validationError(): String? {
		if (name.isBlank()) return "Server name is required"
		if (title.trim().length > MCP_SERVER_TITLE_MAX_LENGTH) return "Title must be at most $MCP_SERVER_TITLE_MAX_LENGTH characters"
		if (description.trim().length > MCP_SERVER_DESCRIPTION_MAX_LENGTH) return "Description must be at most $MCP_SERVER_DESCRIPTION_MAX_LENGTH characters"
		if (transport !in setOf("http", "http-adapter", "stdio")) return "Choose a supported transport"
		if (endpoint.isBlank()) return if (transport == "stdio") "Command is required" else "Server URL is required"
		return variableError(if (transport == "stdio") env else headers)
	}

	fun upsertPayload(): JsonObject {
		require(validationError() == null)
		val variables = if (transport == "stdio") env else headers
		return buildJsonObject {
			put("scope", "device")
			put("patch", buildJsonObject {})
			put("mcp", buildJsonObject {
				put("action", "upsert")
				originalName?.let { put("originalName", it) }
				put("server", buildJsonObject {
					put("name", name.trim())
					put("title", title.trim())
					put("description", description.trim())
					put("transport", transport)
					if (transport == "stdio") {
						put("command", endpoint.trim())
						put("args", parsedArgs())
						put("env", changedVariables(variables))
					} else {
						put("url", endpoint.trim())
						put("headers", changedVariables(variables))
					}
				})
				val removed = removedKeys(variables)
				if (removed.isNotEmpty()) put(if (transport == "stdio") "removeEnv" else "removeHeaders", removed)
			})
		}
	}

	fun deletePayload(): JsonObject {
		val target = originalName ?: name.trim()
		require(target.isNotEmpty())
		return buildJsonObject {
			put("scope", "device")
			put("patch", buildJsonObject {})
			put("mcp", buildJsonObject { put("action", "delete"); put("name", target) })
		}
	}

	private fun parsedArgs(): JsonArray =
		buildJsonArray { args.lineSequence().map(String::trim).filter(String::isNotEmpty).forEach { add(JsonPrimitive(it)) } }
}

fun McpServerSettings.toDraft(): McpServerDraft =
	McpServerDraft(
		originalName = name,
		name = name,
		title = title,
		description = description,
		transport = transport,
		endpoint = endpoint,
		args = args.joinToString("\n"),
		headers = headers.map(McpVariable::toDraft),
		env = env.map(McpVariable::toDraft),
	)

fun List<McpServerSettings>.withQueuedUpsert(draft: McpServerDraft): List<McpServerSettings> {
	require(draft.validationError() == null)
	val variables = if (draft.transport == "stdio") draft.env else draft.headers
	val visible = variables.filterNot { it.removed }.map { variable ->
		val protected = variable.configured || secretKey.matches(variable.key)
		McpVariable(variable.key.trim(), if (protected) "" else variable.value, protected)
	}
	val server = McpServerSettings(
		name = draft.name.trim(),
		title = draft.title.trim().ifEmpty { humanMcpTitle(draft.name.trim()) },
		description = draft.description.trim(),
		transport = draft.transport,
		endpoint = draft.endpoint.trim(),
		args = if (draft.transport == "stdio") draft.args.lineSequence().map(String::trim).filter(String::isNotEmpty).toList() else emptyList(),
		headers = if (draft.transport == "stdio") emptyList() else visible,
		env = if (draft.transport == "stdio") visible else emptyList(),
	)
	val index = indexOfFirst { it.name == (draft.originalName ?: draft.name.trim()) }
	return if (index < 0) this + server else toMutableList().apply { this[index] = server }
}

fun List<McpServerSettings>.withoutServer(name: String): List<McpServerSettings> = filterNot { it.name == name }

private fun McpVariable.toDraft(): McpVariableDraft = McpVariableDraft(key, key, value, configured)

private val secretKey = Regex("(?i).*(api.?key|token|secret|password|authorization|cookie).*")

private fun variableError(variables: List<McpVariableDraft>): String? {
	val active = variables.filterNot { it.removed }
	if (active.any { it.key.isBlank() }) return "Variable names cannot be blank"
	if (active.map { it.key.lowercase() }.distinct().size != active.size) return "Variable names must be unique"
	return null
}

private fun changedVariables(variables: List<McpVariableDraft>): JsonObject =
	buildJsonObject {
		variables.filterNot { it.removed }.forEach { variable ->
			if (!variable.configured || variable.value.isNotEmpty()) put(variable.key.trim(), variable.value)
		}
	}

private fun removedKeys(variables: List<McpVariableDraft>): JsonArray =
	buildJsonArray {
		variables.mapNotNull { variable ->
			variable.originalKey?.takeIf { variable.removed || it != variable.key.trim() }
		}.distinct().forEach { add(JsonPrimitive(it)) }
	}
