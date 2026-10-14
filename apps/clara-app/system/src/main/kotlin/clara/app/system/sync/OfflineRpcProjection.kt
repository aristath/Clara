package clara.app.system.sync

import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.doubleOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonPrimitive

internal fun operationsProjectingRpc(method: String): Set<String> =
	when (method) {
		"settings.get" -> setOf("settings.update")
		"profile.get" -> setOf("profile.update")
		"skills.list" -> setOf("skill.create", "skill.update", "skill.delete", "skill.reset")
		"memory.list", "memory.get", "memory.stats" -> setOf("memory.create", "memory.update", "memory.delete", "memory.reinforce")
		"files.list", "files.read" -> setOf("file.mkdir", "file.create", "file.write", "file.rename", "file.delete")
		"connect.devices" -> setOf("device.revoke", "device.revokeAll")
		"identity.get", "identity.versions" -> setOf("identity.update", "identity.restore")
		"sessions.reactions" -> setOf("message.react", "message.reaction.clear")
		else -> emptySet()
	}

internal fun rpcRefreshAfterWrite(operation: String): String? =
	when (operation) {
		"settings.update" -> "settings.get"
		"profile.update" -> "profile.get"
		"skill.create", "skill.update", "skill.delete", "skill.reset" -> "skills.list"
		"device.revoke", "device.revokeAll" -> "connect.devices"
		"identity.update", "identity.restore" -> "identity.get"
		else -> null
	}

internal fun offlineRpcSeed(
	method: String,
	params: JsonObject = JsonObject(emptyMap()),
): JsonElement? =
	when (method) {
		"settings.get" -> JsonObject(mapOf("userPreferences" to JsonObject(emptyMap()), "device" to JsonObject(emptyMap())))
		"profile.get" -> JsonObject(emptyMap())
		"skills.list" -> JsonArray(emptyList())
		"memory.list" -> JsonObject(mapOf("items" to JsonArray(emptyList()), "total" to JsonPrimitive(0), "source" to JsonPrimitive("offline")))
		"memory.get" -> JsonObject(emptyMap())
		"memory.stats" -> JsonObject(mapOf("totalMemories" to JsonPrimitive(0), "recentMemories" to JsonPrimitive(0), "source" to JsonPrimitive("offline")))
		"files.list" -> {
			val path = params.string("path").orEmpty()
			JsonObject(
				mapOf(
					"path" to JsonPrimitive(path),
					"parentPath" to (fileParent(path).takeIf { path.isNotEmpty() }?.let(::JsonPrimitive) ?: JsonNull),
					"entries" to JsonArray(emptyList()),
				),
			)
		}
		"files.read" -> JsonObject(emptyMap())
		"connect.devices" -> JsonObject(mapOf("devices" to JsonArray(emptyList())))
		"identity.get" -> JsonObject(mapOf("soul" to JsonPrimitive(""), "user" to JsonPrimitive("")))
		"identity.versions" -> JsonObject(mapOf("versions" to JsonArray(emptyList())))
		"sessions.reactions" -> JsonObject(emptyMap())
		else -> null
	}

internal fun offlineRpcFallbackParams(
	method: String,
	params: JsonObject,
	queued: List<OfflineQueuedMutation>,
): JsonObject? {
	if (method !in setOf("files.list", "files.read")) return null
	val requested = params.string("path") ?: return null
	var source = requested
	for (change in queued.asReversed()) {
		val nextPath = change.payload.string("nextPath")
		if (change.operation == "file.rename" && nextPath != null && (source == nextPath || source.startsWith("$nextPath/"))) {
			val path = change.payload.string("path") ?: continue
			source = path + source.removePrefix(nextPath)
		}
	}
	return if (source == requested) null else JsonObject(params + ("path" to JsonPrimitive(source)))
}

/** Apply durable queued writes over a cached RPC snapshot after process death or offline startup. */
internal fun projectOfflineRpc(
	method: String,
	canonical: JsonElement,
	queued: List<OfflineQueuedMutation>,
	params: JsonObject = JsonObject(emptyMap()),
	now: Long = System.currentTimeMillis(),
): JsonElement =
	when (method) {
		"settings.get" -> projectSettings(canonical as? JsonObject ?: return canonical, queued)
		"profile.get" -> projectProfile(canonical as? JsonObject ?: return canonical, queued)
		"skills.list" -> projectSkills(canonical as? JsonArray ?: return canonical, queued)
		"memory.list" -> projectMemoryList(canonical as? JsonObject ?: return canonical, params, queued, now)
		"memory.get" -> projectMemoryGet(canonical as? JsonObject ?: return canonical, params, queued, now)
		"memory.stats" -> projectMemoryStats(canonical as? JsonObject ?: return canonical, queued)
		"files.list" -> projectFilesList(canonical as? JsonObject ?: return canonical, params, queued)
		"files.read" -> projectFileRead(canonical as? JsonObject ?: return canonical, params, queued)
		"connect.devices" -> projectConnectedDevices(canonical as? JsonObject ?: return canonical, queued)
		"identity.get" -> projectIdentityDocument(canonical as? JsonObject ?: return canonical, queued)
		"identity.versions" -> projectIdentityVersions(canonical as? JsonObject ?: return canonical, params, queued, now)
		"sessions.reactions" -> projectSessionReactions(canonical as? JsonObject ?: return canonical, params, queued)
		else -> canonical
	}

private fun projectSessionReactions(
	canonical: JsonObject,
	params: JsonObject,
	queued: List<OfflineQueuedMutation>,
): JsonObject {
	val sessionId = params.string("sessionId") ?: return canonical
	val values = canonical.toMutableMap()
	for (change in queued) {
		if (change.payload.string(LOCAL_REACTION_SESSION_ID) != sessionId) continue
		val messageId = change.payload.integer("messageId")?.toString() ?: continue
		when (change.operation) {
			"message.react" -> change.payload["type"]?.let { values[messageId] = it }
			"message.reaction.clear" -> values.remove(messageId)
		}
	}
	return JsonObject(values)
}

private fun projectIdentityDocument(
	canonical: JsonObject,
	queued: List<OfflineQueuedMutation>,
): JsonObject {
	val values = canonical.toMutableMap()
	val versions = (canonical["versions"] as? JsonObject)?.toMutableMap() ?: mutableMapOf()
	val nextVersions = (canonical["nextVersions"] as? JsonObject)?.toMutableMap() ?: mutableMapOf()
	fun advanceVersion(target: String) {
		val next = nextVersions[target]?.jsonPrimitive?.intOrNull ?: ((versions[target]?.jsonPrimitive?.intOrNull ?: 0) + 1)
		versions[target] = JsonPrimitive(next)
		nextVersions[target] = JsonPrimitive(next + 1)
	}
	for (change in queued) {
		when (change.operation) {
			"identity.update" -> {
				for (target in listOf("soul", "user")) change.payload[target]?.let {
					if (values[target] != it) advanceVersion(target)
					values[target] = it
				}
			}
			"identity.restore" -> {
				val target = change.payload.string("target") ?: continue
				val content = change.payload[LOCAL_IDENTITY_CONTENT] ?: continue
				if (target == "soul" || target == "user") {
					values[target] = content
					advanceVersion(target)
				}
			}
		}
	}
	values["versions"] = JsonObject(versions)
	values["nextVersions"] = JsonObject(nextVersions)
	return JsonObject(values)
}

private fun projectIdentityVersions(
	canonical: JsonObject,
	params: JsonObject,
	queued: List<OfflineQueuedMutation>,
	now: Long,
): JsonObject {
	val target = params.string("target") ?: return canonical
	val versions = (canonical["versions"] as? JsonArray)?.mapNotNull { it as? JsonObject }?.toMutableList() ?: mutableListOf()
	var nextVersion = canonical.integer("nextVersion") ?: ((versions.maxOfOrNull { it.integer("version") ?: 0 } ?: 0) + 1)
	for (change in queued) {
		val content =
			when (change.operation) {
				"identity.update" -> change.payload[target]
				"identity.restore" -> change.payload[LOCAL_IDENTITY_CONTENT].takeIf { change.payload.string("target") == target }
				else -> null
			} ?: continue
		versions.add(
			0,
			JsonObject(
				mapOf(
					"version" to JsonPrimitive(nextVersion++),
					"content" to content,
					"updatedAt" to JsonPrimitive(now),
				),
			),
		)
	}
	return JsonObject(canonical + mapOf("versions" to JsonArray(versions), "nextVersion" to JsonPrimitive(nextVersion)))
}

private fun projectConnectedDevices(
	canonical: JsonObject,
	queued: List<OfflineQueuedMutation>,
): JsonObject {
	val devices = (canonical["devices"] as? JsonArray)?.mapNotNull { it as? JsonObject }?.toMutableList() ?: mutableListOf()
	for (change in queued) {
		when (change.operation) {
			"device.revoke" -> {
				val id = change.payload.integer("id") ?: continue
				val index = devices.indexOfFirst { it.integer("id") == id }
				if (index >= 0) devices[index] = JsonObject(devices[index] + ("revoked" to JsonPrimitive(true)))
			}
			"device.revokeAll" -> devices.indices.forEach { index ->
				devices[index] = JsonObject(devices[index] + ("revoked" to JsonPrimitive(true)))
			}
		}
	}
	return JsonObject(canonical + ("devices" to JsonArray(devices)))
}

private fun projectFilesList(
	canonical: JsonObject,
	params: JsonObject,
	queued: List<OfflineQueuedMutation>,
): JsonElement {
	val requestedPath = params.string("path").orEmpty()
	var currentListingPath = canonical.string("path") ?: requestedPath
	val rows =
		(canonical["entries"] as? JsonArray)
			?.mapNotNull { it as? JsonObject }
			?.associateByTo(linkedMapOf()) { it.string("path").orEmpty() }
			?: linkedMapOf()
	for (change in queued) {
		val path = change.payload.string("path") ?: continue
		when (change.operation) {
			"file.mkdir", "file.create" -> if (fileParent(path) == currentListingPath) {
				rows[path] = projectedFileEntry(path, change.operation == "file.mkdir", change.payload.string("content").orEmpty())
			}
			"file.write" -> if (fileParent(path) == currentListingPath) {
				val current = rows[path]
				if (current != null) rows[path] = projectedFileEntry(path, false, change.payload.string("content").orEmpty(), current)
			}
			"file.rename" -> {
				val nextPath = change.payload.string("nextPath") ?: continue
				if (currentListingPath == path || currentListingPath.startsWith("$path/")) {
					currentListingPath = nextPath + currentListingPath.removePrefix(path)
					val moved =
						rows.values.map { entry ->
							val entryPath = entry.string("path") ?: return@map entry
							if (entryPath == path || entryPath.startsWith("$path/")) {
								renameFileEntry(entry, nextPath + entryPath.removePrefix(path))
							} else {
								entry
							}
						}
					rows.clear()
					moved.associateByTo(rows) { it.string("path").orEmpty() }
					continue
				}
				val current = rows.remove(path) ?: change.payload[LOCAL_FILE_ENTRY] as? JsonObject
				if (fileParent(nextPath) == currentListingPath && current != null) rows[nextPath] = renameFileEntry(current, nextPath)
			}
			"file.delete" -> {
				if (currentListingPath == path || currentListingPath.startsWith("$path/")) return JsonNull
				rows.remove(path)
				rows.keys.filter { it.startsWith("$path/") }.forEach(rows::remove)
			}
		}
	}
	if (currentListingPath != requestedPath) return JsonNull
	val entries =
		rows.values.sortedWith(
			compareByDescending<JsonObject> { it.string("type") == "dir" }
				.thenBy(String.CASE_INSENSITIVE_ORDER) { it.string("name").orEmpty() },
		)
	return JsonObject(
		canonical +
			mapOf(
				"path" to JsonPrimitive(currentListingPath),
				"parentPath" to (fileParent(currentListingPath).takeIf { currentListingPath.isNotEmpty() }?.let(::JsonPrimitive) ?: JsonNull),
				"entries" to JsonArray(entries),
			),
	)
}

private fun projectFileRead(
	canonical: JsonObject,
	params: JsonObject,
	queued: List<OfflineQueuedMutation>,
): JsonElement {
	val requestedPath = params.string("path") ?: canonical.string("path") ?: return canonical
	var result: JsonObject? = canonical.takeIf { it.string("path") != null }
	var currentPath = canonical.string("path") ?: requestedPath
	for (change in queued) {
		val path = change.payload.string("path") ?: continue
		when (change.operation) {
			"file.create", "file.write" -> if (path == currentPath) {
				result = projectedFileContent(path, change.payload.string("content").orEmpty(), result)
			}
			"file.rename" -> {
				val nextPath = change.payload.string("nextPath") ?: continue
				if (currentPath == path || currentPath.startsWith("$path/")) {
					currentPath = nextPath + currentPath.removePrefix(path)
					result = result?.let { renameFileContent(it, currentPath) }
				}
			}
			"file.delete" -> if (currentPath == path || currentPath.startsWith("$path/")) result = null
		}
	}
	return result?.takeIf { currentPath == requestedPath } ?: JsonNull
}

private fun projectedFileEntry(
	path: String,
	directory: Boolean,
	content: String,
	current: JsonObject? = null,
): JsonObject {
	val extension = if (directory) "" else path.substringAfterLast('.', "").let { if (it == path) "" else ".${it.lowercase()}" }
	return JsonObject(
		(current ?: JsonObject(emptyMap())) +
			mapOf(
				"name" to JsonPrimitive(path.substringAfterLast('/')),
				"path" to JsonPrimitive(path),
				"type" to JsonPrimitive(if (directory) "dir" else "file"),
				"sizeBytes" to if (directory) JsonNull else JsonPrimitive(content.toByteArray(Charsets.UTF_8).size),
				"updatedAt" to JsonNull,
				"extension" to JsonPrimitive(extension),
				"textLike" to JsonPrimitive(!directory && extension in TEXT_FILE_EXTENSIONS),
				"image" to JsonPrimitive(!directory && extension in IMAGE_FILE_EXTENSIONS),
			),
	)
}

private fun projectedFileContent(
	path: String,
	content: String,
	current: JsonObject?,
): JsonObject {
	val entry = projectedFileEntry(path, false, content, current)
	return JsonObject(
		entry +
			mapOf(
				"mimeType" to JsonPrimitive(if (entry.boolean("image")) "image/${entry.string("extension")?.removePrefix(".")}" else "text/plain; charset=utf-8"),
				"content" to JsonPrimitive(content),
				"truncated" to JsonPrimitive(false),
			),
	)
}

private fun renameFileEntry(
	current: JsonObject,
	nextPath: String,
): JsonObject =
	projectedFileEntry(nextPath, current.string("type") == "dir", "", current).let { renamed ->
		if (current.string("type") == "file" && current["sizeBytes"] != null) JsonObject(renamed + ("sizeBytes" to checkNotNull(current["sizeBytes"]))) else renamed
	}

private fun renameFileContent(
	current: JsonObject,
	nextPath: String,
): JsonObject =
	JsonObject(current + mapOf("path" to JsonPrimitive(nextPath), "name" to JsonPrimitive(nextPath.substringAfterLast('/'))))

private fun fileParent(path: String): String = path.substringBeforeLast('/', "")

private val TEXT_FILE_EXTENSIONS =
	setOf(".c", ".conf", ".cpp", ".css", ".csv", ".env", ".go", ".html", ".js", ".json", ".jsonl", ".log", ".md", ".mjs", ".py", ".rs", ".sh", ".toml", ".ts", ".txt", ".xml", ".yaml", ".yml")
private val IMAGE_FILE_EXTENSIONS = setOf(".avif", ".gif", ".jpg", ".jpeg", ".png", ".svg", ".webp")

private fun projectMemoryList(
	canonical: JsonObject,
	params: JsonObject,
	queued: List<OfflineQueuedMutation>,
	now: Long,
): JsonObject {
	val initial = (canonical["items"] as? JsonArray)?.mapNotNull { it as? JsonObject }.orEmpty()
	val rows = initial.associateByTo(linkedMapOf()) { it.string("id").orEmpty() }
	val createdIds = linkedSetOf<String>()
	var total = canonical.integer("total") ?: initial.size
	for (change in queued) {
		val id = memoryMutationId(change) ?: continue
		when (change.operation) {
			"memory.create" -> {
				val created = memoryProjection(id, null, change.payload, now)
				if (memoryMatches(created, params)) {
					total += 1
					if ((params.integer("offset") ?: 0) == 0) {
						rows[id] = created
						createdIds += id
					}
				}
			}
			"memory.update" -> {
				val current = rows[id] ?: continue
				val updated = memoryProjection(id, current, change.payload, now)
				if (memoryMatches(updated, params)) rows[id] = updated else { rows.remove(id); total = (total - 1).coerceAtLeast(0) }
			}
			"memory.delete" -> if (rows.remove(id) != null) total = (total - 1).coerceAtLeast(0)
			"memory.reinforce" -> rows[id]?.let { rows[id] = reinforceMemory(it, change.payload, now) }
		}
	}
	val limit = (params.integer("limit") ?: 25).coerceAtLeast(1)
	val items = rows.values.sortedByDescending { it.string("id") in createdIds }.take(limit)
	return JsonObject(canonical + mapOf("items" to JsonArray(items), "total" to JsonPrimitive(total)))
}

private fun projectMemoryGet(
	canonical: JsonObject,
	params: JsonObject,
	queued: List<OfflineQueuedMutation>,
	now: Long,
): JsonElement {
	val requestedId = params.string("id") ?: canonical.string("id") ?: return canonical
	var result: JsonObject? = canonical
	for (change in queued) {
		val id = memoryMutationId(change) ?: continue
		if (id != requestedId) continue
		result =
			when (change.operation) {
				"memory.create", "memory.update" -> memoryProjection(id, result, change.payload, now)
				"memory.delete" -> null
				"memory.reinforce" -> result?.let { reinforceMemory(it, change.payload, now) }
				else -> result
			}
	}
	return result ?: JsonNull
}

private fun projectMemoryStats(
	canonical: JsonObject,
	queued: List<OfflineQueuedMutation>,
): JsonObject {
	var total = canonical.integer("totalMemories") ?: 0
	var recent = canonical.integer("recentMemories") ?: 0
	for (change in queued) {
		when (change.operation) {
			"memory.create" -> { total += 1; recent += 1 }
			"memory.delete" -> total = (total - 1).coerceAtLeast(0)
		}
	}
	return JsonObject(canonical + mapOf("totalMemories" to JsonPrimitive(total), "recentMemories" to JsonPrimitive(recent)))
}

private fun memoryProjection(
	id: String,
	current: JsonObject?,
	patch: JsonObject,
	now: Long,
): JsonObject {
	val values = current?.toMutableMap() ?: linkedMapOf()
	for (key in listOf("content", "tags", "metadata")) patch[key]?.let { values[key] = it }
	values["id"] = JsonPrimitive(id)
	values.putIfAbsent("tags", JsonArray(emptyList()))
	values.putIfAbsent("metadata", JsonObject(emptyMap()))
	values.putIfAbsent("created_at", JsonPrimitive(now))
	values["updated_at"] = JsonPrimitive(now)
	values.putIfAbsent("salience", JsonPrimitive(0.5))
	return JsonObject(values.filterKeys { it != LOCAL_RPC_ENTITY_ID })
}

private fun reinforceMemory(
	current: JsonObject,
	patch: JsonObject,
	now: Long,
): JsonObject {
	val salience = (current["salience"] as? JsonPrimitive)?.doubleOrNull ?: 0.5
	val boost = (patch["boost"] as? JsonPrimitive)?.doubleOrNull ?: 0.05
	return JsonObject(current + mapOf("salience" to JsonPrimitive((salience + boost).coerceIn(0.0, 1.0)), "updated_at" to JsonPrimitive(now)))
}

private fun memoryMatches(
	row: JsonObject,
	params: JsonObject,
): Boolean {
	val query = params.string("query")?.trim().orEmpty()
	if (query.isNotEmpty() && row.string("content")?.contains(query, ignoreCase = true) != true) return false
	val requiredTags = (params["tags"] as? JsonArray)?.mapNotNull { (it as? JsonPrimitive)?.content }?.toSet().orEmpty()
	val rowTags = (row["tags"] as? JsonArray)?.mapNotNull { (it as? JsonPrimitive)?.content }?.toSet().orEmpty()
	return rowTags.containsAll(requiredTags)
}

private fun memoryMutationId(change: OfflineQueuedMutation): String? =
	if (change.operation == "memory.create") {
		change.payload.string(LOCAL_RPC_ENTITY_ID)
	} else {
		change.payload.string("id")
	}

private fun projectSkills(
	canonical: JsonArray,
	queued: List<OfflineQueuedMutation>,
): JsonArray {
	val rows =
		canonical
			.mapNotNull { it as? JsonObject }
			.associateByTo(linkedMapOf()) { it.string("id").orEmpty() }
	for (change in queued) {
		val requestedId = change.payload.string("id") ?: continue
		when (change.operation) {
			"skill.create" -> {
				val id = uniqueSkillId(requestedId, rows.keys)
				rows[id] = skillOverlay(id, null, change.payload)
			}
			"skill.update" -> {
				val current = rows[requestedId] ?: continue
				rows[requestedId] = skillOverlay(requestedId, current, change.payload)
			}
			"skill.delete" -> {
				val current = rows[requestedId] ?: continue
				if (current.boolean("hasCore")) {
					rows[requestedId] =
						skillOverlay(
							requestedId,
							current,
							JsonObject(
								mapOf(
									"name" to (current["name"] ?: JsonPrimitive(requestedId)),
									"description" to (current["description"] ?: JsonPrimitive("")),
									"content" to (current["content"] ?: JsonPrimitive("")),
									"disabled" to JsonPrimitive(true),
								),
							),
						)
				} else {
					rows.remove(requestedId)
				}
			}
			"skill.reset" -> {
				val current = rows[requestedId] ?: continue
				val core = current["coreSnapshot"] as? JsonObject ?: continue
				rows[requestedId] =
					JsonObject(
						current +
							core +
							mapOf(
								"id" to JsonPrimitive(requestedId),
								"source" to JsonPrimitive("core"),
								"disabled" to JsonPrimitive(false),
								"hasCore" to JsonPrimitive(true),
								"hasOverlay" to JsonPrimitive(false),
							),
					)
			}
		}
	}
	return JsonArray(rows.values.toList())
}

private fun skillOverlay(
	id: String,
	current: JsonObject?,
	patch: JsonObject,
): JsonObject {
	val values = current?.toMutableMap() ?: linkedMapOf()
	for (key in listOf("name", "description", "content", "disabled")) patch[key]?.let { values[key] = it }
	values["id"] = JsonPrimitive(id)
	values["source"] = JsonPrimitive("overlay")
	values["hasCore"] = JsonPrimitive(current?.boolean("hasCore") == true)
	values["hasOverlay"] = JsonPrimitive(true)
	values.putIfAbsent("description", JsonPrimitive(""))
	values.putIfAbsent("content", JsonPrimitive(""))
	values.putIfAbsent("disabled", JsonPrimitive(false))
	return JsonObject(values)
}

private fun uniqueSkillId(
	requested: String,
	existing: Set<String>,
): String {
	if (requested !in existing) return requested
	var suffix = 2
	while ("$requested-$suffix" in existing) suffix += 1
	return "$requested-$suffix"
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

private fun JsonObject.boolean(key: String): Boolean =
	(this[key] as? JsonPrimitive)?.content?.toBooleanStrictOrNull() == true

private fun JsonObject.integer(key: String): Int? = (this[key] as? JsonPrimitive)?.intOrNull

private fun JsonObject?.orEmpty(): JsonObject = this ?: JsonObject(emptyMap())

private fun JsonArray?.orEmpty(): JsonArray = this ?: JsonArray(emptyList())

private val SECRET_KEY = Regex("api.?key|token|secret|password|authorization|cookie", RegexOption.IGNORE_CASE)
