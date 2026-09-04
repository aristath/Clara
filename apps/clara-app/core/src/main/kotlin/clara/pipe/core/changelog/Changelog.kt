package clara.pipe.core.changelog

import clara.pipe.core.canonical.CValue
import clara.pipe.core.canonical.canonicalJsonLoose
import clara.pipe.core.canonical.sha256Hex
import clara.pipe.core.canonical.toCValue
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.longOrNull
import kotlinx.serialization.json.put

/**
 * Reference changelog implementation (SPEC §6) — the Kotlin port of
 * packages/clara-pipe/src/changelog.ts. This is the executable spec: it computes
 * sync deltas from in-memory tables exactly as the box's `POST /api/sync` must
 * compute them from SQLite, and the vector tests replay the same scenarios in
 * both languages.
 */

/** Default max rows added across all log-class entities in one response (SPEC §6). */
const val DEFAULT_BATCH_CAP: Int = 500

/** A delete tombstone: the log id plus its own monotonic sequence number. */
data class Tombstone(
	val seq: Long,
	val id: Long,
)

/** An in-memory stand-in for the box's stores, keyed by entity name. */
class MemoryStore(
	val log: MutableMap<String, MutableMap<Long, JsonObject>> = mutableMapOf(),
	val state: MutableMap<String, MutableList<JsonObject>> = mutableMapOf(),
	val tombstones: MutableMap<String, MutableList<Tombstone>> = mutableMapOf(),
)

/** The v1 entity roster (SPEC §6). */
val LOG_ENTITIES: List<String> = listOf("messages", "runs")
val STATE_ENTITIES: List<String> = listOf("sessions", "todos", "events", "identity", "settings", "status", "assets")
val PIPE_ENTITIES: List<String> = LOG_ENTITIES + STATE_ENTITIES

fun isLogEntity(entity: String): Boolean = LOG_ENTITIES.contains(entity)

fun isStateEntity(entity: String): Boolean = STATE_ENTITIES.contains(entity)

/**
 * A sync delta as it appears in a sync.res: the raw JSON object
 * (`{kind: "log", added, deleted, cursor}` or `{kind: "state", version, snapshot?}`).
 */
typealias EntityDelta = JsonObject

data class LogCursor(
	val id: Long,
	val del: Long,
	val upd: Long? = null,
) {
	val asJson: JsonObject
		get() =
			buildJsonObject {
				put("id", JsonPrimitive(id))
				put("del", JsonPrimitive(del))
				upd?.let { put("upd", JsonPrimitive(it)) }
			}
}

data class ChangelogResult(
	val entities: JsonObject,
	val batchSha256: String,
	val truncated: Boolean,
)

/**
 * Compute the changelog for the given cursors. Unknown entity names in
 * `cursors` are ignored (forward compatibility: an older box serving a newer
 * app simply omits entities it doesn't have).
 */
fun computeChangelog(
	store: MemoryStore,
	cursors: JsonObject,
	batchCap: Int = DEFAULT_BATCH_CAP,
): ChangelogResult {
	val entities = LinkedHashMap<String, JsonObject>()

	// --- Log class -----------------------------------------------------------
	var addedSoFar = 0
	var truncated = false

	for (entity in LOG_ENTITIES) {
		val rowsMap = store.log[entity]
		val cursor = logCursor(cursors[entity])
		val allIds = rowsMap?.keys.orEmpty().toList()
		val maxId = if (allIds.isNotEmpty()) allIds.max() else cursor.id
		val ts = (store.tombstones[entity] ?: emptyList()).filter { it.seq > cursor.del }

		if (truncated) {
			// A previous entity used the whole budget: emit nothing, cursor stays.
			entities[entity] =
				buildJsonObject {
					put("kind", JsonPrimitive("log"))
					put("added", JsonArray(emptyList()))
					put("deleted", JsonArray(emptyList()))
					put("cursor", cursor.asJson)
				}
			continue
		}

		val newIds = allIds.filter { it > cursor.id }.sorted()
		val budget = batchCap - addedSoFar
		val take = newIds.take(budget)
		truncated = take.size < newIds.size
		val added = take.mapNotNull { id -> rowsMap?.get(id) }

		val nextIdCursor =
			when {
				take.isNotEmpty() -> take.last()
				truncated -> cursor.id
				else -> maxOf(cursor.id, maxId)
			}
		val nextDelCursor = if (ts.isNotEmpty()) ts.maxOf { it.seq } else cursor.del

		entities[entity] =
			buildJsonObject {
				put("kind", JsonPrimitive("log"))
				put("added", JsonArray(added))
				put("deleted", JsonArray(ts.map { it.id }.sorted().map { JsonPrimitive(it) }))
				put("cursor", LogCursor(nextIdCursor, nextDelCursor, cursor.upd).asJson)
			}
		addedSoFar += added.size
	}

	// --- State class ---------------------------------------------------------
	for (entity in STATE_ENTITIES) {
		val rows = store.state[entity] ?: emptyList()
		val version = stateVersion(rows)
		val clientVersion = (cursors[entity] as? JsonPrimitive)?.takeIf { it.isString }?.content
		entities[entity] =
			buildJsonObject {
				put("kind", JsonPrimitive("state"))
				put("version", JsonPrimitive(version))
				if (clientVersion != version) {
					put("snapshot", JsonArray(rows))
				}
			}
	}

	val entitiesJson = JsonObject(entities)
	return ChangelogResult(entitiesJson, sha256Hex(canonicalJsonLoose(toCValue(entitiesJson))), truncated)
}

/** Parse a log-entity revision cursor; absent/null → {id:0, del:0}. */
fun logCursor(cursor: JsonElement?): LogCursor {
	if (cursor is JsonObject) {
		val id = (cursor["id"] as? JsonPrimitive)?.longOrNull?.takeIf { it >= 0 } ?: 0L
		val del = (cursor["del"] as? JsonPrimitive)?.longOrNull?.takeIf { it >= 0 } ?: 0L
		val upd = (cursor["upd"] as? JsonPrimitive)?.longOrNull?.takeIf { it >= 0 }
		return LogCursor(id, del, upd)
	}
	return LogCursor(0, 0)
}

/** sha256 over loose canonical of the rows sorted by their `id` field. */
fun stateVersion(rows: List<JsonObject>): String {
	val sorted = rows.sortedBy { rowKey(it) }
	return sha256Hex(canonicalJsonLoose(CValue.Arr(sorted.map { toCValue(it) })))
}

/** Deterministic string key for a row's id (v1 rows carry string or safe-integer ids). */
fun rowKey(row: JsonObject): String {
	val id = row["id"] as? JsonPrimitive ?: return ""
	return id.content
}
