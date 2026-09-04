package clara.pipe.core.sync

import clara.pipe.core.canonical.CValue
import clara.pipe.core.canonical.canonicalJsonLoose
import clara.pipe.core.canonical.sha256Hex
import clara.pipe.core.canonical.toCValue
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.boolean
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.longOrNull
import kotlinx.serialization.json.put

/**
 * Client-side sync state machine (SPEC §6) — the Kotlin port of
 * packages/clara-pipe/src/sync-client.ts.
 *
 * Pure functions over a JSON-serializable [SyncState] — the app owns the state
 * (persist it to the local mirror); this module only builds requests and applies
 * verified responses.
 *
 * Invariants:
 * - Cursors advance ONLY after a response whose batchSha256 verified.
 * - Applying the same response twice is a no-op (idempotent by construction).
 * - A checksum mismatch throws; the caller re-requests from the last good
 *   cursors (the state is not mutated before verification).
 */

/** Last good cursor per entity. Log: `{id, del, upd?}` object. State: version string. Absent = baseline. */
class SyncState(
	var cursors: JsonObject = JsonObject(emptyMap()),
)

/** Sink the sync engine feeds applied data into (the local mirror writes). */
interface SyncSink {
	/** Log-class rows added; rows carry an `id` field. Call in ascending id order. */
	fun onLogAdded(
		entity: String,
		rows: List<JsonObject>,
	)

	/** Log-class ids deleted since the cursor. */
	fun onLogDeleted(
		entity: String,
		ids: List<Long>,
	)

	/** State-class full snapshot for an entity whose version changed. */
	fun onStateSnapshot(
		entity: String,
		version: String,
		snapshot: List<JsonObject>,
	)

	/** State-class entity confirmed unchanged (version matches). */
	fun onStateUnchanged(
		entity: String,
		version: String,
	)
}

class SyncError(
	message: String,
) : RuntimeException(message)

/** Build the next sync request from the state. */
fun buildSyncRequest(
	state: SyncState,
	seq: Long,
): JsonObject =
	buildJsonObject {
		put("t", JsonPrimitive("sync.req"))
		put("seq", JsonPrimitive(seq))
		put("cursors", state.cursors)
	}

/**
 * Verify + apply a sync response. Throws [SyncError] on checksum mismatch or
 * malformed entities. On success, mutates [SyncState.cursors] to the response
 * cursors and feeds the sink.
 */
fun applySyncResponse(
	state: SyncState,
	response: JsonObject,
	sink: SyncSink,
) {
	val entities = response["entities"]?.jsonObject ?: throw SyncError("sync: response missing entities")
	val reportedSha = response["batchSha256"]?.jsonPrimitive?.content ?: throw SyncError("sync: response missing batchSha256")
	val expected = sha256Hex(canonicalJsonLoose(toCValue(entities)))
	if (expected != reportedSha) {
		throw SyncError("sync checksum mismatch: got $reportedSha, expected $expected")
	}

	val nextCursors = LinkedHashMap<String, JsonElement>()
	state.cursors.forEach { (k, v) -> nextCursors[k] = v }

	for ((entity, deltaElement) in entities) {
		val delta = deltaElement.jsonObject
		val kind = delta["kind"]?.jsonPrimitive?.content ?: throw SyncError("sync: unknown delta kind for $entity")
		when (kind) {
			"log" -> {
				val c =
					delta["cursor"]?.jsonObject
						?: throw SyncError("sync: invalid log cursor for $entity")
				val id = c["id"]?.jsonPrimitive?.longOrNull
				val del = c["del"]?.jsonPrimitive?.longOrNull
				val updElement = c["upd"]
				val upd = updElement?.jsonPrimitive?.longOrNull
				if (id == null || id < 0 || del == null || del < 0 || (updElement != null && (upd == null || upd < 0))) {
					throw SyncError("sync: invalid log cursor for $entity")
				}
				val added = delta["added"]?.jsonArray?.map { it.jsonObject } ?: emptyList()
				val sorted = added.sortedBy { (it["id"]?.jsonPrimitive?.longOrNull ?: 0L) }
				if (sorted.isNotEmpty()) sink.onLogAdded(entity, sorted)
				val deleted = delta["deleted"]?.jsonArray?.map { it.jsonPrimitive.longOrNull }?.filterNotNull() ?: emptyList()
				val sortedDeleted = deleted.sorted()
				if (sortedDeleted.isNotEmpty()) sink.onLogDeleted(entity, sortedDeleted)
				nextCursors[entity] = c
			}

			"state" -> {
				val version =
					delta["version"]?.jsonPrimitive?.content
						?: throw SyncError("sync: invalid state version for $entity")
				if (version.isEmpty()) throw SyncError("sync: invalid state version for $entity")
				val snapshot = delta["snapshot"]?.jsonArray
				if (snapshot == null) {
					sink.onStateUnchanged(entity, version)
				} else {
					sink.onStateSnapshot(entity, version, snapshot.map { it.jsonObject })
				}
				nextCursors[entity] = JsonPrimitive(version)
			}

			else -> {
				throw SyncError("sync: unknown delta kind for $entity")
			}
		}
	}

	state.cursors = JsonObject(nextCursors)
}

/**
 * The one sync loop: request → apply until a non-truncated response arrives.
 * `send` is the transport callback (the app/edge supplies it). Returns the
 * number of sync.res frames applied.
 */
fun syncUntilCatchedUp(
	state: SyncState,
	sink: SyncSink,
	seqSource: () -> Long,
	send: (JsonObject) -> JsonObject,
): Int {
	var applied = 0
	while (true) {
		val req = buildSyncRequest(state, seqSource())
		val res = send(req)
		val resObj = res.jsonObject
		val truncated = resObj["truncated"]?.jsonPrimitive?.booleanOrNull ?: false
		applySyncResponse(state, resObj, sink)
		applied += 1
		if (!truncated) return applied
	}
}

private val JsonElement.jsonArray: JsonArray?
	get() = this as? JsonArray
