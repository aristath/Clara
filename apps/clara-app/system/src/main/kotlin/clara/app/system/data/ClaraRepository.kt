package clara.app.system.data

import clara.app.system.service.ConnectionSnapshot
import clara.app.system.files.DownloadedFile
import clara.app.system.files.PendingUpload
import clara.app.system.files.RemoteFile
import clara.app.system.files.UploadResult
import clara.app.system.files.UploadCancellationOutcome
import clara.app.system.sync.OfflineQueuedMutation
import clara.app.system.sync.prepareOfflineMutation
import clara.app.system.sync.operationsProjectingRpc
import clara.app.system.sync.offlineRpcSeed
import clara.app.system.sync.offlineRpcFallbackParams
import clara.app.system.sync.projectOfflineRpc
import kotlinx.coroutines.ExperimentalForInheritanceCoroutinesApi
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.FlowCollector
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.update
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import java.util.UUID

/**
 * App-facing Core repository. Domain screens depend on this class, never on a
 * Service singleton or socket, which keeps all state and interactions unit
 * testable with a fake [ClaraDataSource].
 */
class ClaraRepository(
	private val source: ClaraDataSource,
	private val newClientRef: () -> String = { UUID.randomUUID().toString() },
) : AutoCloseable {
	private val recoveryRevision = MutableStateFlow(0L)
	private val mutationRevision = MutableStateFlow(0L)
	val connection: StateFlow<ConnectionSnapshot> = source.connection
	val revision: StateFlow<Long> = CombinedRevisionStateFlow(source.revision, mutationRevision)

	fun rows(entity: String): List<JsonObject> = source.rows(entity)

	fun loadDraft(key: String): String? = source.loadDraft(key)

	fun saveDraft(
		key: String,
		value: String?,
	) = source.saveDraft(key, value)

	fun replaceDrafts(updates: Map<String, String?>): Result<Unit> =
		if (runCatching { source.replaceDrafts(updates) }.getOrDefault(false)) {
			Result.success(Unit)
		} else {
			Result.failure(IllegalStateException("Unable to save drafts"))
		}

	fun loadSensitiveDraft(key: String): String? = source.loadSensitiveDraft(key)

	fun saveSensitiveDraft(
		key: String,
		value: String?,
	): Result<Unit> = runCatching { source.saveSensitiveDraft(key, value) }

	fun replaceSensitiveDrafts(updates: Map<String, String?>): Result<Unit> =
		if (runCatching { source.replaceSensitiveDrafts(updates) }.getOrDefault(false)) {
			Result.success(Unit)
		} else {
			Result.failure(IllegalStateException("Unable to save encrypted drafts"))
		}

	fun failedChanges(): List<FailedChange> = source.failedChanges()

	fun queuedChanges(operations: Set<String>): List<QueuedChange> = source.queuedChanges(operations)

	fun observeFailedChanges(): Flow<List<FailedChange>> =
		combine(source.revision, recoveryRevision) { _, _ -> source.failedChanges() }.distinctUntilChanged()

	fun retryFailedChange(idemKey: String): Result<Unit> {
		if (!source.retryFailedChange(idemKey)) return Result.failure(IllegalStateException("Failed change not found"))
		recoveryRevision.update { it + 1 }
		return Result.success(Unit)
	}

	fun discardFailedChange(idemKey: String): Result<Unit> {
		if (!source.discardFailedChange(idemKey)) return Result.failure(IllegalStateException("Failed change not found"))
		recoveryRevision.update { it + 1 }
		return Result.success(Unit)
	}

	fun keepFailedConflict(idemKey: String): Result<Unit> {
		if (!source.keepFailedConflict(idemKey)) return Result.failure(IllegalStateException("Conflict is not ready to resolve"))
		recoveryRevision.update { it + 1 }
		return Result.success(Unit)
	}

	fun observeRows(entity: String): Flow<List<JsonObject>> = source.revision.map { source.rows(entity) }

	fun mutate(
		op: String,
		payload: JsonObject = buildJsonObject {},
	): Result<Unit> {
		val prepared = prepareMutation(op, payload)
		if (!source.enqueue(op, prepared)) return Result.failure(IllegalStateException("Unable to queue change"))
		mutationRevision.update { it + 1 }
		return Result.success(Unit)
	}

	fun mutateWithDraftUpdates(
		op: String,
		payload: JsonObject = buildJsonObject {},
		draftUpdates: Map<String, String?>,
	): Result<Unit> {
		val prepared = prepareMutation(op, payload)
		when (source.amendFailedConflictWithDraftUpdates(op, prepared, draftUpdates)) {
			ConflictAmendResult.AMENDED -> {
				mutationRevision.update { it + 1 }
				return Result.success(Unit)
			}
			ConflictAmendResult.FAILED -> return Result.failure(IllegalStateException("Unable to amend conflicted change"))
			ConflictAmendResult.NOT_FOUND -> Unit
		}
		if (!runCatching { source.enqueueWithDraftUpdates(op, prepared, draftUpdates) }.getOrDefault(false)) {
			return Result.failure(IllegalStateException("Unable to queue change and update drafts"))
		}
		mutationRevision.update { it + 1 }
		return Result.success(Unit)
	}

	fun mutateWithSensitiveDraftUpdates(
		op: String,
		payload: JsonObject = buildJsonObject {},
		draftUpdates: Map<String, String?>,
	): Result<Unit> {
		val prepared = prepareMutation(op, payload)
		if (!runCatching { source.enqueueWithSensitiveDraftUpdates(op, prepared, draftUpdates) }.getOrDefault(false)) {
			return Result.failure(IllegalStateException("Unable to queue change and update encrypted drafts"))
		}
		mutationRevision.update { it + 1 }
		return Result.success(Unit)
	}

	private fun prepareMutation(
		op: String,
		payload: JsonObject,
	): JsonObject {
		val entity =
			when (op) {
				"todo.create" -> "todos"
				"event.create" -> "events"
				"todo.update", "todo.delete" -> "todos"
				"event.update", "event.delete" -> "events"
				"session.clear" -> "messages"
				else -> null
			}
		return if (entity == null && op != "memory.create" && op != "phone.calendar.link") {
				payload
			} else {
				prepareOfflineMutation(
					op,
					payload,
					entity?.let(source::rows).orEmpty(),
					source.queuedChanges(
						when (entity) {
							"todos" -> setOf("todo.create", "todo.update", "todo.delete")
							"events" -> setOf("event.create", "event.update", "event.delete")
							else -> setOf(op)
						},
					).map { OfflineQueuedMutation(it.operation, it.payload, it.status == QueuedChangeStatus.FAILED) },
					newClientRef,
				)
			}
	}

	suspend fun read(
		method: String,
		params: JsonObject = buildJsonObject {},
	): Result<JsonElement> =
		runCatching {
			val operations = operationsProjectingRpc(method)
			if (operations.isEmpty()) {
				source.rpc(method, params)
			} else {
				val queued =
					source.queuedChanges(operations).map {
						OfflineQueuedMutation(it.operation, it.payload, it.status == QueuedChangeStatus.FAILED)
					}
				val canonical =
					runCatching { source.rpc(method, params) }
						.recoverCatching { failure ->
							val fallback = offlineRpcFallbackParams(method, params, queued) ?: throw failure
							source.rpc(method, fallback)
						}.getOrElse { failure ->
						if (queued.isEmpty()) throw failure
						offlineRpcSeed(method, params) ?: throw failure
					}
				projectOfflineRpc(
					method,
					canonical,
					queued,
					params,
				)
			}
		}

	suspend fun download(
		remote: RemoteFile,
		expectedSha256: String? = null,
	): Result<DownloadedFile> = runCatching { source.download(remote, expectedSha256) }

	suspend fun upload(
		pending: PendingUpload,
		onProgress: (sent: Long, total: Long) -> Unit = { _, _ -> },
	): Result<UploadResult> =
		pending.completedResult
			?.let { Result.success(UploadResult(pending.uploadId, it)) }
			?: runCatching { source.upload(pending, onProgress) }

	suspend fun cancelUpload(uploadId: String): Result<UploadCancellationOutcome> = runCatching { source.cancelUpload(uploadId) }

	override fun close() {
		source.close()
	}
}

@OptIn(ExperimentalForInheritanceCoroutinesApi::class)
private class CombinedRevisionStateFlow(
	private val remote: StateFlow<Long>,
	private val local: StateFlow<Long>,
) : StateFlow<Long> {
	override val value: Long get() = remote.value + local.value
	override val replayCache: List<Long> get() = listOf(value)

	override suspend fun collect(collector: FlowCollector<Long>): Nothing {
		combine(remote, local) { remoteValue, localValue -> remoteValue + localValue }.collect(collector)
		error("A StateFlow cannot complete")
	}
}
