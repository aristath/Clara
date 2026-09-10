package clara.app.system.sync

import android.util.Log
import clara.app.system.automation.AutomationLocalPendingChange
import clara.app.system.automation.AutomationRepository
import clara.app.system.automation.parseAutomationRules
import clara.app.system.automation.planAutomationLocalOwnership
import clara.app.system.pipe.PipeConnection
import clara.app.system.pipe.PipeError
import clara.app.system.pipe.rpc
import clara.app.system.pipe.syncReq
import clara.app.system.pipe.write
import clara.pipe.core.sync.SyncSink
import clara.pipe.core.sync.SyncState
import clara.pipe.core.sync.applySyncResponse
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.longOrNull
import kotlinx.serialization.json.put
import java.util.UUID
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Drives mirror freshness over a live [PipeConnection], delegating the
 * protocol state machine to :core (the vector-proven Kotlin port of
 * packages/clara-pipe/sync-client): request → verify batchSha256 → apply →
 * advance cursors, until a non-truncated response arrives.
 *
 * This class owns: cursor persistence (mirror DB), the mirror sink (writes),
 * and the outbox (pending writes, drained idempotently). The service owns
 * dialing and calls [adopt] with a connected, authenticated connector.
 */
class SyncEngine(
	private val scope: CoroutineScope,
	private val db: MirrorDb,
) {
	private companion object {
		const val TAG = "SyncEngine"
	}

	private val mutex = Mutex()

	var connector: PipeConnection? = null
	var onSynced: () -> Unit = {}

	/** A write was acked; [ref] is the op's ref (e.g. {sessionId, runId} for chat.send). */
	var onWriteAcked: (op: String, idemKey: String, ref: JsonObject?) -> Unit = { _, _, _ -> }
	var onOutboxChanged: () -> Unit = {}
	var onChatSessionInvalidated: () -> Unit = {}

	private var liveSync: EventDrivenSyncLoop? = null

	@Volatile
	var lastError: String? = null
		private set

	@Volatile
	var lastSyncAt: Long = 0
		private set

	/**
	 * Attach a connector the service dialed (hello + auth done) and make sure
	 * the sync cycle loop is running against it.
	 */
	fun adopt(
		conn: PipeConnection,
	) {
		connector?.close()
		connector = conn
		conn.onClosed = { reason ->
			lastError = "pipe closed: $reason"
			// The owning service re-dials the configured endpoint.
		}
		val existing = liveSync
		if (existing != null) {
			existing.wake()
			return
		}
		Log.i(TAG, "event-driven sync started")
		liveSync =
			EventDrivenSyncLoop(
				scope = scope,
				synchronize = { outboundFirst -> mutex.withLock { cycleOnce(outboundFirst) } },
				onFailure = { failure ->
					lastError = "sync failed: ${failure.message ?: failure::class.java.simpleName}"
					Log.w(TAG, "event-driven sync failed", failure)
				},
			)
	}

	/** Run one sync cycle immediately (e.g. after a stream.end or an enqueue). */
	fun nudge() {
		val c = connector ?: return
		if (!c.isOpen) return
		liveSync?.wake()
	}

	/** Deliver locally queued user/device events before doing any opportunistic cache refresh. */
	fun nudgeWrites() {
		val c = connector ?: return
		if (!c.isOpen) return
		liveSync?.wake(outboundFirst = true)
	}

	/** Perform one bounded caller-owned catch-up without starting the live loop. */
	suspend fun catchUpOnce(conn: PipeConnection) {
		connector = conn
		try {
			mutex.withLock { cycleOnce() }
		} finally {
			if (connector === conn) connector = null
		}
	}

	fun stop() {
		liveSync?.close()
		liveSync = null
		connector?.close()
		connector = null
	}

	/** Serialize one canonical cache page with cursor application. */
	suspend fun <T> updateCanonicalCache(block: suspend (PipeConnection) -> T): T =
		mutex.withLock {
			val c = connector?.takeIf { it.isOpen } ?: error("Clara is offline")
			block(c)
		}

	private suspend fun cycleOnce(outboundFirst: Boolean = false) {
		val c = connector ?: return
		db.flushAutomationEventBatches()
		runSyncCycle(
			pull = { pullMirror(c) },
			drain = { drainOutbox(c) },
			reconcile = ::reconcileAutomationLocalOwnership,
			outboundFirst = outboundFirst,
		)
	}

	/**
	 * Reconcile only after a verified mirror pull. The second drain/pull makes a
	 * successful claim visible as a mirrored grant in the same live cycle.
	 */
	private fun reconcileAutomationLocalOwnership(): Boolean {
		val rules =
			parseAutomationRules(
				db.rows(AutomationRepository.RULES_ENTITY).values.mapNotNull { raw ->
					runCatching { Json.parseToJsonElement(raw) as? JsonObject }.getOrNull()
				},
			)
		val ownershipOps = setOf(AutomationRepository.OP_LOCAL_CLAIM, AutomationRepository.OP_LOCAL_RELEASE)
		val pending =
			db.outboxForOperations(ownershipOps).mapNotNull { item ->
				runCatching {
					AutomationLocalPendingChange(item.idemKey, item.op, item.payloadObject())
				}.getOrNull()
			}
		val plan = planAutomationLocalOwnership(rules, pending)
		var changed = false
		for (idemKey in plan.discardIdemKeys) {
			changed = db.discardAutomationLocalOwnershipOutbox(idemKey) || changed
		}
		for (release in plan.releases) {
			val payload =
				buildJsonObject {
					put("id", release.ruleId)
					put("grant_id", release.grantId)
				}
			changed =
				db.enqueueOutbox(
					AutomationRepository.OP_LOCAL_RELEASE,
					payload,
					"automation-local-release-${UUID.randomUUID()}",
				) || changed
		}
		for (rule in plan.claims) {
			val payload =
				buildJsonObject {
					put("id", rule.id)
					put("expected_revision", rule.revision)
				}
			changed =
				db.enqueueOutbox(
					AutomationRepository.OP_LOCAL_CLAIM,
					payload,
					"automation-local-claim-${UUID.randomUUID()}",
				) || changed
		}
		if (changed) onOutboxChanged()
		return changed
	}

	private suspend fun pullMirror(c: PipeConnection) {
		val state = loadState()
		val sink = MirrorSink(db)
		pullAndCheckpointSyncBatches(
			state = state,
			sink = sink,
			request = { cursors ->
				val response = c.request(c.syncReq(cursors, MIRROR_BATCH_CAP), timeoutMs = 30_000).jsonObject
				val error = (response["error"] as? JsonPrimitive)?.content
				if (!error.isNullOrBlank()) throw PipeError("Core sync failed: $error")
				response
			},
			checkpoint = ::saveState,
			shouldContinue = { db.pendingOutbox().isEmpty() },
			onBatchApplied = {
				lastSyncAt = System.currentTimeMillis()
				lastError = null
				onSynced()
			},
		)
	}

	// --- cursor persistence ---------------------------------------------------
	// sync_state rows: log entities store cursor_id/cursor_del; state entities
	// store the version string. SyncState.cursors JSON: entity → {id,del,upd} | "v".

	private val logEntities = listOf("messages", "runs")
	private val stateEntities = MIRROR_STATE_ENTITIES

	private fun loadState(): SyncState {
		val cursors = LinkedHashMap<String, JsonElement>()
		for (entity in logEntities) {
			val st = db.getSyncState(entity) ?: continue
			cursors[entity] =
				buildJsonObject {
					put("id", JsonPrimitive(st.cursorId.toString()))
					put("del", JsonPrimitive(st.cursorDel.toString()))
					put("upd", JsonPrimitive(st.cursorUpd.toString()))
				}
		}
		for (entity in stateEntities) {
			val st = db.getSyncState(entity) ?: continue
			if (st.version != null) cursors[entity] = JsonPrimitive(st.version)
		}
		return SyncState(JsonObject(cursors))
	}

	private fun saveState(state: SyncState) {
		for (entity in logEntities) {
			val cur = state.cursors[entity] ?: continue
			val obj = cur as? JsonObject ?: continue
			val id = obj["id"]?.jsonPrimitive?.longOrNull ?: 0L
			val del = obj["del"]?.jsonPrimitive?.longOrNull ?: 0L
			val upd = obj["upd"]?.jsonPrimitive?.longOrNull ?: 0L
			db.setSyncState(entity, "log", id, del, null, upd)
		}
		for (entity in stateEntities) {
			val cur = state.cursors[entity] ?: continue
			if (cur is JsonPrimitive) db.setSyncState(entity, "state", 0, 0, cur.content)
		}
	}

	// --- outbox -----------------------------------------------------------------

	private suspend fun drainOutbox(c: PipeConnection): Boolean {
		var changed = false
		for (item in db.pendingOutbox()) {
			val payload = item.payloadObject()
			if (shouldDeferOutboxWrite(payload) { dependency -> db.outboxItem(dependency) != null }) continue
			try {
				val candidate = if (item.op == "chat.send" || item.op == "chat.steer") chatWirePayload(payload) else payload
				val wirePayload =
					when (
						val resolution =
							resolveOfflineWirePayload(
								item.op,
								candidate,
								remoteRpcIdFor = db::remoteRpcIdForLocal,
								remoteIdFor = db::remoteIdForLocal,
							)
					) {
						is OfflineWirePayload.Ready -> resolution.payload
						is OfflineWirePayload.Waiting -> {
							if (!db.hasLocalEntityReference(resolution.entity, resolution.localId)) {
								db.outboxError(item.idemKey, "local_reference_missing", retryable = false)
								onOutboxChanged()
							}
							return changed
						}
						is OfflineWirePayload.WaitingForRpcEntity -> {
							if (!db.hasRpcLocalEntityReference(resolution.entity, resolution.localId)) {
								db.outboxError(item.idemKey, "local_reference_missing", retryable = false)
								onOutboxChanged()
							}
							return changed
						}
						is OfflineWirePayload.Invalid -> {
							db.outboxError(item.idemKey, resolution.reason, retryable = false)
							onOutboxChanged()
							return changed
						}
					}
				val resp = c.request(c.write(item.op, wirePayload, item.idemKey), timeoutMs = 30_000).jsonObject
				val ok = resp["ok"]?.jsonPrimitive?.booleanOrNull == true
				val error = resp["error"]?.jsonPrimitive?.content
				val retryable = resp["retryable"]?.jsonPrimitive?.booleanOrNull == true
				if (ok) {
					val ref = resp["ref"] as? JsonObject
					if (!db.prepareOutboxAcknowledgement(item.op, item.idemKey, ref)) {
						db.outboxError(item.idemKey, "ack_reference_missing", retryable = true)
						onOutboxChanged()
						return changed
					}
					val replacementSession = ref?.get("sessionId")?.jsonPrimitive?.content
					chatRecoverySession(payload)?.let { staleSession ->
						if (replacementSession != null) {
							db.retargetChatWrites(staleSession, replacementSession, item.idemKey) { "chat-${UUID.randomUUID()}" }
						}
					}
					refreshRpcAfterWrite(c, item.op, payload, ref)
					// Persist operation-specific acknowledgement state while the exact
					// outbox payload is still available for crash recovery. Callback
					// failures must not strand a Core-accepted mutation locally.
					runCatching { onWriteAcked(item.op, item.idemKey, ref) }
					db.completeOutboxAcknowledgement(item.op, item.idemKey)
					onOutboxChanged()
					changed = true
				} else {
					val recovery = missingChatSessionRecovery(item, error, "chat-${UUID.randomUUID()}")
					if (recovery != null && db.replaceOutboxForRecovery(item.idemKey, recovery)) {
						onChatSessionInvalidated()
						return true
					}
					db.outboxError(item.idemKey, error ?: "write failed", retryable = retryable)
					onOutboxChanged()
				}
			} catch (t: Throwable) {
				db.outboxError(item.idemKey, t.message ?: "write failed", retryable = true)
				onOutboxChanged()
				return changed // pipe may be dead; stop this cycle
			}
		}
		return changed
	}

	private suspend fun refreshRpcAfterWrite(
		connector: PipeConnection,
		operation: String,
		payload: JsonObject,
		ref: JsonObject?,
	) {
		rpcRefreshAfterWrite(operation)?.let { method ->
			refreshRpcCache(connector, method, JsonObject(emptyMap()))
		}
		if (operation == "identity.update" || operation == "identity.restore") {
			for ((method, params) in db.cachedRpcRequests(setOf("identity.versions"))) {
				refreshRpcCache(connector, method, params)
			}
			return
		}
		if (operation == "message.react" || operation == "message.reaction.clear") {
			val affectedSession = payload[LOCAL_REACTION_SESSION_ID]?.jsonPrimitive?.content
			for ((method, params) in db.cachedRpcRequests(setOf("sessions.reactions"))) {
				if (affectedSession == null || params["sessionId"]?.jsonPrimitive?.content == affectedSession) {
					refreshRpcCache(connector, method, params)
				}
			}
			return
		}
		if (operation.startsWith("file.")) {
			refreshFilesAfterWrite(connector, operation, payload)
			return
		}
		if (!operation.startsWith("memory.")) return
		val affectedId =
			if (operation == "memory.create") {
				ref?.get("id")?.jsonPrimitive?.content
			} else {
				payload["id"]?.jsonPrimitive?.content?.let { id -> db.remoteRpcIdForLocal("memory", id) ?: id }
			}
		for ((method, params) in db.cachedRpcRequests(setOf("memory.list", "memory.stats", "memory.get"))) {
			if (method == "memory.get") {
				if (params["id"]?.jsonPrimitive?.content != affectedId) continue
				if (operation == "memory.delete") {
					db.deleteCachedRpc(method, params)
					continue
				}
			}
			refreshRpcCache(connector, method, params)
		}
	}

	private suspend fun refreshFilesAfterWrite(
		connector: PipeConnection,
		operation: String,
		payload: JsonObject,
	) {
		val path = payload["path"]?.jsonPrimitive?.content ?: return
		val nextPath = payload["nextPath"]?.jsonPrimitive?.content
		val sourceParent = path.substringBeforeLast('/', "")
		val destinationParent = nextPath?.substringBeforeLast('/', "")
		val cached = db.cachedRpcRequests(setOf("files.list", "files.read"))
		for ((method, params) in cached) {
			val cachedPath = params["path"]?.jsonPrimitive?.content ?: continue
			if (operation == "file.rename" && nextPath != null && (cachedPath == path || cachedPath.startsWith("$path/"))) {
				val movedPath = nextPath + cachedPath.removePrefix(path)
				val movedParams = JsonObject(params + ("path" to JsonPrimitive(movedPath)))
				refreshRpcCache(connector, method, movedParams)
				db.deleteCachedRpc(method, params)
				continue
			}
			if (operation == "file.delete" && (cachedPath == path || cachedPath.startsWith("$path/"))) {
				db.deleteCachedRpc(method, params)
				continue
			}
			val refresh =
				when (method) {
					"files.list" -> cachedPath == sourceParent || cachedPath == destinationParent
					"files.read" -> operation == "file.write" && cachedPath == path
					else -> false
				}
			if (refresh) refreshRpcCache(connector, method, params)
		}
	}

	private suspend fun refreshRpcCache(
		connector: PipeConnection,
		method: String,
		params: JsonObject,
	) {
		val refreshed = connector.request(connector.rpc(method, params), timeoutMs = 30_000).jsonObject
		if (refreshed["ok"]?.jsonPrimitive?.booleanOrNull != true) {
			error((refreshed["error"] as? JsonPrimitive)?.content ?: "rpc_refresh_failed")
		}
		db.cacheRpc(method, params, refreshed["result"] ?: JsonNull)
	}
}

/**
 * Keeps a connected phone fully caught up without polling an idle Core.
 * Wake-ups are conflated, but one received during synchronization remains
 * queued for a follow-up pass, so no canonical change can be stranded.
 */
internal class EventDrivenSyncLoop(
	scope: CoroutineScope,
	private val synchronize: suspend (outboundFirst: Boolean) -> Unit,
	private val onFailure: (Throwable) -> Unit = {},
	private val initialRetryDelayMs: Long = 1_000L,
	private val maximumRetryDelayMs: Long = 30_000L,
) : AutoCloseable {
	private val wakeups = Channel<Unit>(Channel.CONFLATED)
	private val outboundRequested = AtomicBoolean(false)
	private val job: Job =
		scope.launch {
			for (ignored in wakeups) {
				var retryDelayMs = initialRetryDelayMs
				var outboundFirst = outboundRequested.getAndSet(false)
				while (isActive) {
					outboundFirst = outboundFirst || outboundRequested.getAndSet(false)
					val failure = runCatching { synchronize(outboundFirst) }.exceptionOrNull()
					if (failure == null) break
					onFailure(failure)
					delay(retryDelayMs)
					retryDelayMs = (retryDelayMs * 2).coerceAtMost(maximumRetryDelayMs)
				}
			}
		}

	init {
		wake()
	}

	fun wake(outboundFirst: Boolean = false) {
		if (outboundFirst) outboundRequested.set(true)
		wakeups.trySend(Unit)
	}

	override fun close() {
		wakeups.close()
		job.cancel()
	}
}

internal val MIRROR_STATE_ENTITIES =
	listOf(
		"sessions",
		"todos",
		"events",
		"identity",
		"settings",
		"status",
		"notifications",
		"phoneCommands",
		"deviceCommands",
		"deviceCalendars",
		"calendarLinks",
		"contextPreferences",
		"contextPlaces",
		"automationRules",
		"automationRuns",
		"assets",
		"contextSummaries",
	)

/**
 * Pull first so a slow or backlogged outbox can never starve commands and
 * notifications sent from Clara to the phone. Pulls, drains, and local
 * reconciliation then settle as a bounded loop: a follow-up pull may itself
 * create durable work, such as a newly displayed notification receipt, which
 * must be sent before a one-time background worker exits.
 */
internal suspend fun runSyncCycle(
	pull: suspend () -> Unit,
	drain: suspend () -> Boolean,
	reconcile: () -> Boolean,
	outboundFirst: Boolean = false,
) {
	if (outboundFirst) drain()
	pull()
	repeat(MAX_SYNC_SETTLE_PASSES) {
		val drained = drain()
		val reconciled = reconcile()
		val reconciledDrain = if (reconciled) drain() else false
		if (!drained && !reconciled && !reconciledDrain) return
		pull()
	}
	error("Sync cycle did not settle after $MAX_SYNC_SETTLE_PASSES passes")
}

private const val MAX_SYNC_SETTLE_PASSES = 8

/**
 * Apply and durably checkpoint every verified mirror batch. A baseline sync can
 * span several large responses; if its transport drops between them, the next
 * connection must resume from the last good cursor instead of starting over.
 */
internal suspend fun pullAndCheckpointSyncBatches(
	state: SyncState,
	sink: SyncSink,
	request: suspend (JsonObject) -> JsonObject,
	checkpoint: (SyncState) -> Unit,
	onBatchApplied: () -> Unit = {},
	shouldContinue: () -> Boolean = { true },
) {
	while (true) {
		val response = request(state.cursors)
		applySyncResponse(state, response, sink)
		checkpoint(state)
		onBatchApplied()
		if (response["truncated"]?.jsonPrimitive?.booleanOrNull != true || !shouldContinue()) return
	}
}

internal const val CHAT_RECOVERY_SESSION = "_claraRecoverySessionId"
const val CHAT_LOCAL_CREATED_AT = "_claraLocalCreatedAt"
const val CHAT_LOCAL_ORDER_AFTER_ID = "_claraLocalOrderAfterId"
private const val MIRROR_BATCH_CAP = 500

internal data class ChatSessionRecovery(
	val staleSessionId: String,
	val payload: JsonObject,
	val idemKey: String,
)

internal fun MirrorDb.OutboxItem.payloadObject(): JsonObject = Json.parseToJsonElement(payload).jsonObject

internal fun missingChatSessionRecovery(
	item: MirrorDb.OutboxItem,
	error: String?,
	newIdemKey: String,
): ChatSessionRecovery? {
	if (item.op != "chat.send" || error != "session_not_found") return null
	val payload = runCatching(item::payloadObject).getOrNull() ?: return null
	if (CHAT_RECOVERY_SESSION in payload) return null
	val staleSession = payload["sessionId"]?.jsonPrimitive?.content?.takeIf(String::isNotBlank) ?: return null
	val recovered =
		JsonObject(
			payload
				.filterKeys { it != "sessionId" }
				.plus(CHAT_RECOVERY_SESSION to JsonPrimitive(staleSession)),
		)
	return ChatSessionRecovery(staleSession, recovered, newIdemKey)
}

internal fun chatWirePayload(payload: JsonObject): JsonObject =
	JsonObject(payload.filterKeys { it !in setOf(CHAT_RECOVERY_SESSION, CHAT_LOCAL_CREATED_AT, CHAT_LOCAL_ORDER_AFTER_ID, LOCAL_OUTBOX_DEPENDENCY) })

internal fun shouldDeferOutboxWrite(
	payload: JsonObject,
	isUnresolved: (String) -> Boolean,
): Boolean = payload[LOCAL_OUTBOX_DEPENDENCY]?.jsonPrimitive?.content?.let(isUnresolved) == true

internal fun chatRecoverySession(payload: JsonObject): String? =
	payload[CHAT_RECOVERY_SESSION]?.jsonPrimitive?.content?.takeIf(String::isNotBlank)

/** Mirror writes for the :core sync state machine. */
internal class MirrorSink(
	private val db: MirrorDb,
) : SyncSink {
	override fun onLogAdded(
		entity: String,
		rows: List<JsonObject>,
	) {
		val map = LinkedHashMap<String, String>()
		for (row in rows) {
			val id = row["id"]?.jsonPrimitive?.content ?: continue
			map["$entity:$id"] = row.toString()
		}
		if (map.isNotEmpty()) db.upsertRows(entity, map)
	}

	override fun onLogDeleted(
		entity: String,
		ids: List<Long>,
	) {
		if (ids.isEmpty()) return
		val rowKeys =
			if (entity == "runs") runRowKeysForTombstones(db.rows(entity), ids.toSet())
			else ids.map { "$entity:$it" }
		if (rowKeys.isNotEmpty()) db.deleteRows(entity, rowKeys)
	}

	override fun onStateSnapshot(
		entity: String,
		version: String,
		snapshot: List<JsonObject>,
	) {
		val map = LinkedHashMap<String, String>()
		for (row in snapshot) {
			val id = row["id"]?.jsonPrimitive?.content ?: continue
			map["$entity:$id"] = row.toString()
		}
		if (entity == "deviceCommands") {
			db.replaceDeviceCommandRowsAndQueueAcks(map)
		} else {
			db.replaceRows(entity, map)
		}
		if (entity == "todos" || entity == "events") {
			db.markCanonicalEntityReferencesSeen(entity, snapshot.mapNotNull { it["id"]?.jsonPrimitive?.intOrNull })
		}
		db.setSyncState(entity, "state", 0, 0, version)
	}

	override fun onStateUnchanged(
		entity: String,
		version: String,
	) {
		db.setSyncState(entity, "state", 0, 0, version)
	}
}

internal fun runRowKeysForTombstones(
	rows: Map<String, String>,
	deletedRowIds: Set<Long>,
): List<String> =
	rows.mapNotNull { (rowKey, payload) ->
		val rowId =
			runCatching { Json.parseToJsonElement(payload).jsonObject["rowid"]?.jsonPrimitive?.longOrNull }.getOrNull()
		rowKey.takeIf { rowId in deletedRowIds }
	}
