package clara.app.system.data

import clara.app.system.service.ConnectionSnapshot
import clara.app.system.files.DownloadedFile
import clara.app.system.files.PendingUpload
import clara.app.system.files.RemoteFile
import clara.app.system.files.UploadResult
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.update
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject

/**
 * App-facing Core repository. Domain screens depend on this class, never on a
 * Service singleton or socket, which keeps all state and interactions unit
 * testable with a fake [ClaraDataSource].
 */
class ClaraRepository(
	private val source: ClaraDataSource,
) : AutoCloseable {
	private val recoveryRevision = MutableStateFlow(0L)
	val connection: StateFlow<ConnectionSnapshot> = source.connection
	val revision: StateFlow<Long> = source.revision

	fun rows(entity: String): List<JsonObject> = source.rows(entity)

	fun loadDraft(key: String): String? = source.loadDraft(key)

	fun saveDraft(
		key: String,
		value: String?,
	) = source.saveDraft(key, value)

	fun loadSensitiveDraft(key: String): String? = source.loadSensitiveDraft(key)

	fun saveSensitiveDraft(
		key: String,
		value: String?,
	) = source.saveSensitiveDraft(key, value)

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

	fun observeRows(entity: String): Flow<List<JsonObject>> = source.revision.map { source.rows(entity) }

	fun mutate(
		op: String,
		payload: JsonObject = buildJsonObject {},
	): Result<Unit> =
		if (source.enqueue(op, payload)) Result.success(Unit) else Result.failure(IllegalStateException("Unable to queue change"))

	suspend fun read(
		method: String,
		params: JsonObject = buildJsonObject {},
	): Result<JsonElement> = runCatching { source.rpc(method, params) }

	suspend fun download(
		remote: RemoteFile,
		expectedSha256: String? = null,
	): Result<DownloadedFile> = runCatching { source.download(remote, expectedSha256) }

	suspend fun upload(
		pending: PendingUpload,
		onProgress: (sent: Long, total: Long) -> Unit = { _, _ -> },
	): Result<UploadResult> = runCatching { source.upload(pending, onProgress) }

	suspend fun cancelUpload(uploadId: String): Result<Unit> = runCatching { source.cancelUpload(uploadId) }

	override fun close() = source.close()
}
