package clara.app.system.sync

import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.doubleOrNull
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import java.security.MessageDigest

internal const val LOCAL_ENTITY_ID = "_clara_local_id"
internal const val LOCAL_ENTITY_REF = "_clara_local_ref"
internal const val LOCAL_RPC_ENTITY_ID = "_clara_rpc_local_id"
const val LOCAL_FILE_ENTRY = "_clara_file_entry"
const val LOCAL_IDENTITY_CONTENT = "_clara_identity_content"
const val LOCAL_REACTION_SESSION_ID = "_clara_reaction_session_id"
const val LOCAL_SESSION_RETAINED_IDS = "_clara_session_retained_ids"
const val LOCAL_SESSION_REMOVED_IDS = "_clara_session_removed_ids"
const val LOCAL_OUTBOX_DEPENDENCY = "_clara_depends_on"

internal data class OfflineQueuedMutation(
	val operation: String,
	val payload: JsonObject,
	val failed: Boolean = false,
)

internal data class LocalEntityReference(
	val entity: String,
	val localId: Int,
	val clientRef: String,
	val createPayload: JsonObject,
	val remoteId: Int?,
	val canonicalSeen: Boolean = false,
)

internal data class SessionHistoryProjectionMutation(
	val sessionId: String,
	val removedIds: Set<String>,
)

internal sealed interface OfflineWirePayload {
	data class Ready(val payload: JsonObject) : OfflineWirePayload
	data class Waiting(val entity: String, val localId: Int) : OfflineWirePayload
	data class WaitingForRpcEntity(val entity: String, val localId: String) : OfflineWirePayload
	data class Invalid(val reason: String) : OfflineWirePayload
}

internal fun operationsProjecting(entity: String): Set<String> =
	when (entity) {
		"todos" -> setOf("todo.create", "todo.update", "todo.delete")
		"events" -> setOf("event.create", "event.update", "event.delete")
		"sessions" -> setOf("session.create", "session.rename", "session.agent", "session.voice", "session.archive", "session.delete")
		"runs" -> setOf("chat.stop")
		"calendarLinks" ->
			setOf(
				"phone.calendar.link",
				"phone.calendar.promote",
				"phone.calendar.demote",
				"phone.calendar.detach",
				"phone.calendar.move",
				"phone.calendar.conflict.resolve",
			)
		else -> emptySet()
	}

internal fun prepareOfflineMutation(
	operation: String,
	payload: JsonObject,
	canonicalRows: List<JsonObject>,
	queued: List<OfflineQueuedMutation>,
	newClientRef: () -> String,
): JsonObject {
	if (operation == "session.clear") {
		if (payload[LOCAL_SESSION_REMOVED_IDS] is JsonArray) return payload
		val sessionId = payload["sessionId"]?.jsonPrimitive?.content ?: return payload
		val removedIds =
			canonicalRows.mapNotNull { row ->
				if (row["session_id"]?.jsonPrimitive?.content != sessionId) return@mapNotNull null
				row["id"]?.jsonPrimitive?.content
			}
		return JsonObject(
			payload +
				(LOCAL_SESSION_REMOVED_IDS to buildJsonArray { removedIds.forEach { add(JsonPrimitive(it)) } }),
		)
	}
	if (operation == "memory.create" || operation == "phone.calendar.link") {
		if (payload.rpcLocalId() != null) return payload
		val prefix = if (operation == "memory.create") "local-memory" else "local-calendar-link"
		return JsonObject(payload + (LOCAL_RPC_ENTITY_ID to JsonPrimitive("$prefix-${newClientRef()}")))
	}
	prepareEntityPrecondition(operation, payload, canonicalRows)?.let { return it }
	val entity = createEntity(operation) ?: return payload
	if (payload.localId() != null && payload.clientRef() != null) return payload
	val occupied = buildSet {
		canonicalRows.mapNotNullTo(this) { it["id"]?.jsonPrimitive?.intOrNull }
		queued.mapNotNullTo(this) { it.payload.localId() }
	}
	repeat(100) {
		val clientRef = newClientRef()
		val localId = localIdFor(entity, clientRef)
		if (localId !in occupied) {
			return JsonObject(
				payload +
					mapOf(
						LOCAL_ENTITY_ID to JsonPrimitive(localId),
						LOCAL_ENTITY_REF to JsonPrimitive(clientRef),
					),
			)
		}
	}
	error("Unable to allocate a local entity identity")
}

private fun prepareEntityPrecondition(
	operation: String,
	payload: JsonObject,
	rows: List<JsonObject>,
): JsonObject? {
	if (payload["ifMatch"] is JsonObject) return payload
	val entity = mutationIdEntity(operation) ?: return null
	val id = payload["id"]?.jsonPrimitive?.intOrNull ?: return payload
	val current = rows.firstOrNull { it["id"]?.jsonPrimitive?.intOrNull == id } ?: return payload
	val fields =
		if (operation == deleteOperation(entity)) {
			entityMutableFields(entity)
		} else {
			entityMutableFields(entity).filterTo(linkedSetOf()) { it in payload }
		}
	if (fields.isEmpty()) return payload
	val base = buildJsonObject {
		for (field in fields) put(field, entityFieldValue(entity, field, current))
	}
	return JsonObject(payload + ("ifMatch" to base))
}

private fun entityMutableFields(entity: String): LinkedHashSet<String> =
	when (entity) {
		"todos" ->
			linkedSetOf(
				"title",
				"description",
				"done",
				"priority",
				"tags",
				"dependencyIds",
				"dueAt",
				"metadata",
				"sortOrder",
				"archived",
				"recurrence",
			)
		"events" -> linkedSetOf("title", "description", "allDay", "metadata", "at", "duration", "recurrence")
		else -> linkedSetOf()
	}

private fun entityFieldValue(
	entity: String,
	field: String,
	row: JsonObject,
): JsonElement =
	when (entity to field) {
		"todos" to "title" -> row.value("title") ?: JsonPrimitive("Untitled")
		"todos" to "description" -> row.value("description") ?: JsonPrimitive("")
		"todos" to "done" -> JsonPrimitive(row.booleanValue("done") ?: false)
		"todos" to "priority" -> row.value("priority") ?: JsonPrimitive("normal")
		"todos" to "tags" -> row.jsonValue("tags") ?: JsonArray(emptyList())
		"todos" to "dependencyIds" -> row.jsonValue("dependencyIds", "dependencies") ?: JsonArray(emptyList())
		"todos" to "dueAt" -> row.jsonValue("dueAt", "due_at") ?: JsonNull
		"todos" to "metadata" -> row.jsonValue("metadata") ?: JsonObject(emptyMap())
		"todos" to "sortOrder" -> JsonPrimitive(row.numberValue("sortOrder", "sort_order") ?: 0.0)
		"todos" to "archived" ->
			JsonPrimitive(
				row.booleanValue("archived")
					?: row.value("archivedAt", "archived_at")?.let { it !is JsonNull }
					?: false,
			)
		"todos" to "recurrence" -> row.jsonValue("recurrence") ?: JsonNull
		"events" to "title" -> row.value("title") ?: JsonPrimitive("Untitled")
		"events" to "description" -> row.value("description") ?: JsonPrimitive("")
		"events" to "allDay" -> JsonPrimitive(row.booleanValue("allDay", "all_day") ?: false)
		"events" to "metadata" -> row.jsonValue("metadata") ?: JsonObject(emptyMap())
		"events" to "at" -> row.jsonValue("at") ?: JsonObject(emptyMap())
		"events" to "duration" -> row.value("duration") ?: JsonPrimitive("PT0S")
		"events" to "recurrence" -> row.jsonValue("recurrence") ?: JsonNull
		else -> JsonNull
	}

private fun JsonObject.value(vararg names: String): JsonElement? = names.firstNotNullOfOrNull { this[it] }

private fun JsonObject.jsonValue(vararg names: String): JsonElement? {
	val value = value(*names) ?: return null
	if (value !is JsonPrimitive || !value.isString) return value
	return runCatching { Json.parseToJsonElement(value.content) }.getOrElse { value }
}

private fun JsonObject.booleanValue(vararg names: String): Boolean? {
	val value = value(*names) as? JsonPrimitive ?: return null
	return value.booleanOrNull ?: value.intOrNull?.let { it != 0 } ?: value.content.toBooleanStrictOrNull()
}

private fun JsonObject.numberValue(vararg names: String): Double? {
	val value = value(*names) as? JsonPrimitive ?: return null
	return value.doubleOrNull ?: value.content.toDoubleOrNull()
}

internal fun projectOfflineRows(
	entity: String,
	canonicalRows: List<JsonObject>,
	queued: List<OfflineQueuedMutation>,
	references: List<LocalEntityReference> = emptyList(),
	now: Long = System.currentTimeMillis(),
): List<JsonObject> {
	if (entity !in setOf("todos", "events", "sessions", "runs", "calendarLinks")) return canonicalRows
	if (entity == "sessions") return projectSessions(canonicalRows, queued, now)
	if (entity == "runs") return projectRuns(canonicalRows, queued, now)
	if (entity == "calendarLinks") return projectCalendarLinks(canonicalRows, queued, now)

	val rows = linkedMapOf<Int, JsonObject>()
	val withoutId = mutableListOf<JsonObject>()
	val resolvedIds = references.filter { it.entity == entity && it.remoteId != null }.associate { it.localId to checkNotNull(it.remoteId) }
	for (row in canonicalRows) {
		val id = row["id"]?.jsonPrimitive?.intOrNull
		if (id == null) withoutId += row else rows[id] = row
	}
	for (reference in references.filter { it.entity == entity && it.remoteId != null && !it.canonicalSeen }) {
		val remoteId = checkNotNull(reference.remoteId)
		if (remoteId !in rows) rows[remoteId] = createProjection(entity, reference.createPayload, remoteId, rows.values, resolvedIds)
	}
	for (change in queued) {
		when (change.operation) {
			createOperation(entity) -> {
				val localId = change.payload.localId() ?: continue
				rows[localId] = createProjection(entity, change.payload, localId, rows.values, resolvedIds)
			}
			updateOperation(entity) -> {
				val rawId = change.payload["id"]?.jsonPrimitive?.intOrNull ?: continue
				val id = resolvedIds[rawId] ?: rawId
				val current = rows[id] ?: continue
				rows[id] = mergeEntityPatch(entity, current, resolveProjectedReferences(entity, change.payload, resolvedIds))
			}
			deleteOperation(entity) -> {
				val rawId = change.payload["id"]?.jsonPrimitive?.intOrNull ?: continue
				val id = resolvedIds[rawId] ?: rawId
				rows.remove(id)
			}
		}
	}
	return withoutId + rows.values
}

internal fun resolveOfflineWirePayload(
	operation: String,
	payload: JsonObject,
	remoteRpcIdFor: (entity: String, localId: String) -> String? = { _, _ -> null },
	remoteIdFor: (entity: String, localId: Int) -> Int?,
): OfflineWirePayload {
	val output =
		payload
			.filterKeys {
				it != LOCAL_ENTITY_ID &&
					it != LOCAL_ENTITY_REF &&
					it != LOCAL_RPC_ENTITY_ID &&
					it != LOCAL_FILE_ENTRY &&
					it != LOCAL_IDENTITY_CONTENT &&
					it != LOCAL_REACTION_SESSION_ID &&
					it != LOCAL_SESSION_RETAINED_IDS &&
					it != LOCAL_SESSION_REMOVED_IDS &&
					it != LOCAL_OUTBOX_DEPENDENCY
			}
			.toMutableMap()
	val idEntity = mutationIdEntity(operation)
	if (idEntity != null) {
		val id = output["id"]?.jsonPrimitive?.intOrNull
		if (id != null && id < 0) {
			val remote = remoteIdFor(idEntity, id) ?: return OfflineWirePayload.Waiting(idEntity, id)
			output["id"] = JsonPrimitive(remote)
		}
	}
	if (operation.startsWith("todo.")) {
		val dependencies = output["dependencyIds"] as? JsonArray
		if (dependencies != null) {
			val resolved = mutableListOf<JsonElement>()
			for (value in dependencies) {
				val id = value.jsonPrimitive.intOrNull
				if (id == null) return OfflineWirePayload.Invalid("todo_dependency_invalid")
				if (id < 0) {
					val remote = remoteIdFor("todos", id) ?: return OfflineWirePayload.Waiting("todos", id)
					resolved += JsonPrimitive(remote)
				} else {
					resolved += value
				}
			}
			output["dependencyIds"] = JsonArray(resolved)
		}
		val ifMatch = output["ifMatch"] as? JsonObject
		val baseDependencies = ifMatch?.get("dependencyIds") as? JsonArray
		if (ifMatch != null && baseDependencies != null) {
			val resolved = mutableListOf<JsonElement>()
			for (value in baseDependencies) {
				val id = value.jsonPrimitive.intOrNull ?: return OfflineWirePayload.Invalid("todo_precondition_invalid")
				if (id < 0) {
					val remote = remoteIdFor("todos", id) ?: return OfflineWirePayload.Waiting("todos", id)
					resolved += JsonPrimitive(remote)
				} else {
					resolved += value
				}
			}
			output["ifMatch"] = JsonObject(ifMatch + ("dependencyIds" to JsonArray(resolved)))
		}
	}
	if (operation == "phone.calendar.link") {
		val eventId = output["event_id"]?.jsonPrimitive?.intOrNull
		if (eventId != null && eventId < 0) {
			val remote = remoteIdFor("events", eventId) ?: return OfflineWirePayload.Waiting("events", eventId)
			output["event_id"] = JsonPrimitive(remote)
		}
	}
	if (operation in setOf("memory.update", "memory.delete", "memory.reinforce")) {
		val id = output["id"]?.jsonPrimitive?.content
		if (id != null && id.startsWith("local-memory-")) {
			val remote = remoteRpcIdFor("memory", id) ?: return OfflineWirePayload.WaitingForRpcEntity("memory", id)
			output["id"] = JsonPrimitive(remote)
		}
	}
	if (operation in CALENDAR_LINK_ID_OPERATIONS) {
		val id = output["link_id"]?.jsonPrimitive?.content
		if (id != null && id.startsWith("local-calendar-link-")) {
			val remote = remoteRpcIdFor("calendarLink", id) ?: return OfflineWirePayload.WaitingForRpcEntity("calendarLink", id)
			output["link_id"] = JsonPrimitive(remote)
		}
	}
	return OfflineWirePayload.Ready(JsonObject(output))
}

internal fun sessionHistoryProjectionForMutation(
	operation: String,
	payload: JsonObject,
): SessionHistoryProjectionMutation? {
	if (operation !in setOf("session.clear", "session.replace")) return null
	val sessionId = payload["sessionId"]?.jsonPrimitive?.content?.takeIf(String::isNotBlank) ?: return null
	val removed = payload[LOCAL_SESSION_REMOVED_IDS] as? JsonArray ?: return null
	return SessionHistoryProjectionMutation(
		sessionId,
		removed.mapNotNull { (it as? JsonPrimitive)?.content?.takeIf(String::isNotBlank) }.toSet(),
	)
}

internal fun rpcLocalReferenceForCreate(
	operation: String,
	payload: JsonObject,
): Pair<String, String>? =
	when (operation) {
		"memory.create" -> payload.rpcLocalId()?.let { "memory" to it }
		"phone.calendar.link" -> payload.rpcLocalId()?.let { "calendarLink" to it }
		else -> null
	}

internal fun resolveRpcProjectionPayload(
	operation: String,
	payload: JsonObject,
	remoteIdFor: (entity: String, localId: String) -> String?,
): JsonObject {
	if (operation in setOf("memory.update", "memory.delete", "memory.reinforce")) {
		val id = payload["id"]?.jsonPrimitive?.content ?: return payload
		val remote = remoteIdFor("memory", id) ?: return payload
		return JsonObject(payload + ("id" to JsonPrimitive(remote)))
	}
	if (operation in CALENDAR_LINK_ID_OPERATIONS) {
		val id = payload["link_id"]?.jsonPrimitive?.content ?: return payload
		val remote = remoteIdFor("calendarLink", id) ?: return payload
		return JsonObject(payload + ("link_id" to JsonPrimitive(remote)))
	}
	return payload
}

private val CALENDAR_LINK_ID_OPERATIONS =
	setOf(
		"phone.calendar.promote",
		"phone.calendar.demote",
		"phone.calendar.detach",
		"phone.calendar.move",
		"phone.calendar.conflict.resolve",
	)

internal fun localReferenceForCreate(
	operation: String,
	payload: JsonObject,
): LocalEntityReference? {
	val entity = createEntity(operation) ?: return null
	val localId = payload.localId() ?: return null
	val clientRef = payload.clientRef() ?: return null
	return LocalEntityReference(entity, localId, clientRef, payload, null)
}

private fun projectSessions(
	canonicalRows: List<JsonObject>,
	queued: List<OfflineQueuedMutation>,
	now: Long,
): List<JsonObject> {
	val rows = canonicalRows.associateByTo(linkedMapOf()) { it["id"]?.jsonPrimitive?.content.orEmpty() }
	for (change in queued) {
		val id = change.payload["sessionId"]?.jsonPrimitive?.content ?: continue
		val current = rows[id]
		when (change.operation) {
			"session.rename" -> if (current != null) rows[id] = JsonObject(current + ("name" to (change.payload["name"] ?: JsonNull)))
			"session.agent" -> if (current != null) rows[id] = JsonObject(current + ("agent_id" to (change.payload["agentId"] ?: JsonNull)))
			"session.voice" -> if (current != null) {
				val voice = change.payload.filterKeys { it in setOf("tts_enabled", "listening_mode") }
				rows[id] = JsonObject(current + voice)
			}
			"session.archive" -> if (current != null) {
				val archived = change.payload["archived"]?.jsonPrimitive?.content?.toBooleanStrictOrNull() != false
				rows[id] = JsonObject(current + ("archived_at" to if (archived) JsonPrimitive(now) else JsonNull) + if (archived) mapOf("listening_mode" to JsonPrimitive("disabled")) else emptyMap())
			}
			"session.delete" -> rows.remove(id)
		}
	}
	return rows.values.toList()
}

private fun projectRuns(
	canonicalRows: List<JsonObject>,
	queued: List<OfflineQueuedMutation>,
	now: Long,
): List<JsonObject> {
	val rows = canonicalRows.toMutableList()
	for (change in queued) {
		if (change.operation != "chat.stop") continue
		val sessionId = change.payload["sessionId"]?.jsonPrimitive?.content
		val runId = change.payload["runId"]?.jsonPrimitive?.content
		for (index in rows.indices) {
			val current = rows[index]
			if (current["status"]?.jsonPrimitive?.content != "running") continue
			val matches =
				(runId != null && current["id"]?.jsonPrimitive?.content == runId) ||
					(sessionId != null && current["ref_id"]?.jsonPrimitive?.content == sessionId)
			if (!matches) continue
			rows[index] =
				JsonObject(
					current +
						mapOf(
							"status" to JsonPrimitive("interrupted"),
							"updated_at" to JsonPrimitive(now),
						),
				)
		}
	}
	return rows
}

private fun projectCalendarLinks(
	canonicalRows: List<JsonObject>,
	queued: List<OfflineQueuedMutation>,
	now: Long,
): List<JsonObject> {
	val rows = canonicalRows.associateByTo(linkedMapOf()) { it["id"]?.jsonPrimitive?.content.orEmpty() }
	for (change in queued) {
		if (change.operation == "phone.calendar.link") {
			val id = change.payload.rpcLocalId() ?: continue
			rows[id] =
				buildJsonObject {
					put("id", id)
					put("provider_calendar_id", change.payload["provider_calendar_id"] ?: JsonPrimitive(""))
					put("provider_event_id", JsonNull)
					put("entity_type", "event")
					put("entity_id", change.payload["event_id"] ?: JsonNull)
					put("ownership", "linked")
					put("state", "pending_create")
					put("conflict_json", JsonNull)
					put("created_at", now)
					put("updated_at", now)
				}
			continue
		}
		val id = change.payload["link_id"]?.jsonPrimitive?.content ?: continue
		val current = rows[id] ?: continue
		val patch = current.toMutableMap()
		when (change.operation) {
			"phone.calendar.promote" -> {
				patch["ownership"] = JsonPrimitive("linked")
				patch["conflict_json"] = JsonNull
			}
			"phone.calendar.demote" -> {
				patch["ownership"] = JsonPrimitive("device_only")
				patch["state"] = JsonPrimitive("active")
				patch["conflict_json"] = JsonNull
			}
			"phone.calendar.detach" -> {
				patch["state"] = JsonPrimitive("pending_delete")
				patch["conflict_json"] = JsonNull
			}
			"phone.calendar.move" -> {
				change.payload["provider_calendar_id"]?.let { patch["provider_calendar_id"] = it }
				patch["state"] = JsonPrimitive("pending_update")
				patch["conflict_json"] = JsonNull
			}
			"phone.calendar.conflict.resolve" -> {
				patch["state"] = JsonPrimitive("pending_update")
				patch["conflict_json"] = JsonNull
			}
		}
		patch["updated_at"] = JsonPrimitive(now)
		rows[id] = JsonObject(patch)
	}
	return rows.values.toList()
}

private fun createProjection(
	entity: String,
	payload: JsonObject,
	id: Int,
	currentRows: Collection<JsonObject>,
	resolvedIds: Map<Int, Int>,
): JsonObject {
	val values = resolveProjectedReferences(entity, payload, resolvedIds).filterKeys { it != LOCAL_ENTITY_ID && it != LOCAL_ENTITY_REF }.toMutableMap()
	values["id"] = JsonPrimitive(id)
	when (entity) {
		"todos" -> {
			values.putIfAbsent("title", JsonPrimitive("Untitled"))
			values.putIfAbsent("description", JsonPrimitive(""))
			values.putIfAbsent("done", JsonPrimitive(false))
			values.putIfAbsent("priority", JsonPrimitive("normal"))
			values.putIfAbsent("tags", JsonArray(emptyList()))
			values.putIfAbsent("dependencyIds", JsonArray(emptyList()))
			values.putIfAbsent("metadata", JsonObject(emptyMap()))
			values.putIfAbsent("recurrence", JsonNull)
			values.putIfAbsent(
				"sortOrder",
				JsonPrimitive(currentRows.mapNotNull(::sortOrder).maxOrNull()?.plus(1_024.0) ?: 1_024.0),
			)
		}
		"events" -> {
			values.putIfAbsent("title", JsonPrimitive("Untitled"))
			values.putIfAbsent("description", JsonPrimitive(""))
			values.putIfAbsent("allDay", JsonPrimitive(false))
			values.putIfAbsent("duration", JsonPrimitive("PT0S"))
			values.putIfAbsent("metadata", JsonObject(emptyMap()))
			values.putIfAbsent("recurrence", JsonNull)
		}
	}
	return JsonObject(values)
}

private fun resolveProjectedReferences(
	entity: String,
	payload: JsonObject,
	resolvedIds: Map<Int, Int>,
): JsonObject {
	val values = payload.toMutableMap()
	val id = values["id"]?.jsonPrimitive?.intOrNull
	if (id != null && id < 0) values["id"] = JsonPrimitive(resolvedIds[id] ?: id)
	if (entity == "todos") {
		val dependencies = values["dependencyIds"] as? JsonArray
		if (dependencies != null) {
			values["dependencyIds"] =
				JsonArray(
					dependencies.map { value ->
						val dependencyId = value.jsonPrimitive.intOrNull
						if (dependencyId == null) value else JsonPrimitive(resolvedIds[dependencyId] ?: dependencyId)
					},
				)
		}
	}
	return JsonObject(values)
}

private fun mergeEntityPatch(
	entity: String,
	current: JsonObject,
	patch: JsonObject,
): JsonObject {
	val values = current.toMutableMap()
	when (entity) {
		"todos" -> {
			if ("dependencyIds" in patch) values.remove("dependencies")
			if ("dueAt" in patch) values.remove("due_at")
			if ("sortOrder" in patch) values.remove("sort_order")
			if ("archived" in patch) values.remove("archived_at")
		}
		"events" -> if ("allDay" in patch) values.remove("all_day")
	}
	for ((key, value) in patch) if (key !in setOf(LOCAL_ENTITY_ID, LOCAL_ENTITY_REF)) values[key] = value
	return JsonObject(values)
}

private fun sortOrder(row: JsonObject): Double? =
	row["sortOrder"]?.jsonPrimitive?.doubleOrNull
		?: row["sort_order"]?.jsonPrimitive?.content?.toDoubleOrNull()

private fun JsonObject.localId(): Int? = this[LOCAL_ENTITY_ID]?.jsonPrimitive?.intOrNull

private fun JsonObject.clientRef(): String? =
	(this[LOCAL_ENTITY_REF] as? JsonPrimitive)?.content?.takeIf(String::isNotBlank)

private fun JsonObject.rpcLocalId(): String? =
	(this[LOCAL_RPC_ENTITY_ID] as? JsonPrimitive)?.content?.takeIf(String::isNotBlank)

private fun localIdFor(entity: String, clientRef: String): Int {
	val digest = MessageDigest.getInstance("SHA-256").digest("$entity:$clientRef".toByteArray(Charsets.UTF_8))
	val positive =
		((digest[0].toLong() and 0xff) shl 24) or
			((digest[1].toLong() and 0xff) shl 16) or
			((digest[2].toLong() and 0xff) shl 8) or
			(digest[3].toLong() and 0xff)
	return (-1L - (positive and Int.MAX_VALUE.toLong())).toInt()
}

private fun createEntity(operation: String): String? =
	when (operation) {
		"todo.create" -> "todos"
		"event.create" -> "events"
		else -> null
	}

private fun mutationIdEntity(operation: String): String? =
	when (operation) {
		"todo.update", "todo.delete" -> "todos"
		"event.update", "event.delete" -> "events"
		else -> null
	}

private fun createOperation(entity: String): String = if (entity == "todos") "todo.create" else "event.create"

private fun updateOperation(entity: String): String = if (entity == "todos") "todo.update" else "event.update"

private fun deleteOperation(entity: String): String = if (entity == "todos") "todo.delete" else "event.delete"
