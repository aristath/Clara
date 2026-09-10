package clara.app.system.data

import android.content.Context
import android.util.Log
import clara.app.system.service.ConnectionSnapshot
import clara.app.system.service.DataSyncService
import clara.app.system.security.SensitiveDraftStore
import clara.app.system.sync.MirrorDb
import clara.app.system.sync.resolveRpcProjectionPayload
import clara.app.system.files.DownloadedFile
import clara.app.system.files.DurableUploadQueue
import clara.app.system.files.LocalUploadStore
import clara.app.system.files.PendingUpload
import clara.app.system.files.RemoteFile
import clara.app.system.files.UploadCancellationOutcome
import clara.app.system.files.UploadResult
import clara.app.system.service.ClaraBackgroundSync
import kotlinx.coroutines.flow.StateFlow
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject

data class FailedChange(
	val idemKey: String,
	val operation: String,
	val attempts: Int,
	val error: String,
	val fields: List<String> = emptyList(),
)

enum class ConflictAmendResult {
	NOT_FOUND,
	AMENDED,
	FAILED,
}

enum class QueuedChangeStatus {
	PENDING,
	FAILED,
}

/** A decrypted in-memory view of a durable outbox row. */
data class QueuedChange(
	val idemKey: String,
	val operation: String,
	val payload: JsonObject,
	val status: QueuedChangeStatus,
	val attempts: Int,
	val error: String?,
)

/** Injectable storage/transport seam used by every domain repository. */
interface ClaraDataSource : AutoCloseable {
	val connection: StateFlow<ConnectionSnapshot>
	val revision: StateFlow<Long>

	fun rows(entity: String): List<JsonObject>

	fun loadDraft(key: String): String?

	fun saveDraft(
		key: String,
		value: String?,
	)

	/** Unsupported sources reject related draft changes instead of partially applying them. */
	fun replaceDrafts(updates: Map<String, String?>): Boolean = false

	/** Queue an ordinary mutation and apply its related draft changes as one durable commit. */
	fun enqueueWithDraftUpdates(
		op: String,
		payload: JsonObject,
		draftUpdates: Map<String, String?>,
	): Boolean = false

	fun loadSensitiveDraft(key: String): String?

	fun saveSensitiveDraft(
		key: String,
		value: String?,
	)

	/** Unsupported sources reject encrypted related-draft changes rather than applying only part of them. */
	fun replaceSensitiveDrafts(updates: Map<String, String?>): Boolean = false

	/** Queue a mutation and retire its encrypted form draft in one durable commit. */
	fun enqueueWithSensitiveDraftUpdates(
		op: String,
		payload: JsonObject,
		draftUpdates: Map<String, String?>,
	): Boolean = false

	fun failedChanges(): List<FailedChange> = emptyList()

	fun queuedChanges(operations: Set<String>): List<QueuedChange> = emptyList()

	fun retryFailedChange(idemKey: String): Boolean = false

	fun discardFailedChange(idemKey: String): Boolean = false

	/** Explicitly rebase a same-field conflict after the user chooses to keep the phone version. */
	fun keepFailedConflict(idemKey: String): Boolean = false

	/** Replace a conflicted entity edit and its form drafts in one durable transaction. */
	fun amendFailedConflictWithDraftUpdates(
		op: String,
		payload: JsonObject,
		draftUpdates: Map<String, String?>,
	): ConflictAmendResult = ConflictAmendResult.NOT_FOUND

	fun enqueue(
		op: String,
		payload: JsonObject,
	): Boolean

	suspend fun rpc(
		method: String,
		params: JsonObject = JsonObject(emptyMap()),
	): JsonElement

	suspend fun download(
		remote: RemoteFile,
		expectedSha256: String? = null,
	): DownloadedFile

	suspend fun upload(
		pending: PendingUpload,
		onProgress: (sent: Long, total: Long) -> Unit = { _, _ -> },
	): UploadResult

	suspend fun cancelUpload(uploadId: String): UploadCancellationOutcome
}

/** Production data source: local mirror/outbox plus the live service pipe. */
class ServiceClaraDataSource(
	context: Context,
) : ClaraDataSource {
	private val appContext = context.applicationContext
	private val mirror = MirrorDb(appContext)
	private val sensitiveDrafts = SensitiveDraftStore(appContext)

	override val connection: StateFlow<ConnectionSnapshot> = DataSyncService.connectionState
	override val revision: StateFlow<Long> = DataSyncService.dataRevision

	override fun rows(entity: String): List<JsonObject> =
		DataSyncService.INSTANCE?.mirrorRows(entity) ?: mirror.projectedRows(entity)

	override fun loadDraft(key: String): String? =
		DataSyncService.INSTANCE?.db?.loadDraft(key) ?: mirror.loadDraft(key)

	override fun saveDraft(
		key: String,
		value: String?,
	) {
		val target = DataSyncService.INSTANCE?.db ?: mirror
		if (value == null) target.deleteDraft(key) else target.saveDraft(key, value)
	}

	override fun replaceDrafts(updates: Map<String, String?>): Boolean =
		(DataSyncService.INSTANCE?.db ?: mirror).replaceDrafts(updates)

	override fun enqueueWithDraftUpdates(
		op: String,
		payload: JsonObject,
		draftUpdates: Map<String, String?>,
	): Boolean {
		val service = DataSyncService.INSTANCE
		val target = service?.db ?: mirror
		val queued = target.enqueueOutboxAndReplaceDrafts(op, payload, java.util.UUID.randomUUID().toString(), draftUpdates)
		if (queued) runCatching { service?.nudgeWrites() ?: DataSyncService.start(appContext) }
		return queued
	}

	override fun loadSensitiveDraft(key: String): String? {
		val target = DataSyncService.INSTANCE?.db ?: mirror
		target.loadSensitiveDraft(key)?.let { stored ->
			runCatching { sensitiveDrafts.save(key, null) }
			return stored
		}
		val legacy = sensitiveDrafts.loadResult(key).getOrNull() ?: return null
		if (target.replaceSensitiveDrafts(mapOf(key to legacy))) runCatching { sensitiveDrafts.save(key, null) }
		return legacy
	}

	override fun saveSensitiveDraft(
		key: String,
		value: String?,
	) {
		check(replaceSensitiveDrafts(mapOf(key to value))) { "Unable to save encrypted draft" }
	}

	override fun replaceSensitiveDrafts(updates: Map<String, String?>): Boolean {
		val replaced = (DataSyncService.INSTANCE?.db ?: mirror).replaceSensitiveDrafts(updates)
		if (replaced) updates.keys.forEach { key -> runCatching { sensitiveDrafts.save(key, null) } }
		return replaced
	}

	override fun enqueueWithSensitiveDraftUpdates(
		op: String,
		payload: JsonObject,
		draftUpdates: Map<String, String?>,
	): Boolean {
		val service = DataSyncService.INSTANCE
		val target = service?.db ?: mirror
		val queued =
			target.enqueueOutboxAndReplaceSensitiveDrafts(
				op,
				payload,
				java.util.UUID.randomUUID().toString(),
				draftUpdates,
			)
		if (queued) {
			draftUpdates.keys.forEach { key -> runCatching { sensitiveDrafts.save(key, null) } }
			runCatching { service?.nudgeWrites() ?: DataSyncService.start(appContext) }
		}
		return queued
	}

	override fun failedChanges(): List<FailedChange> =
		(DataSyncService.INSTANCE?.db ?: mirror).failedOutbox().map { item ->
			val payload = MirrorJson.parseObject(item.payload)
			FailedChange(
				item.idemKey,
				item.op,
				item.attempts,
				item.lastError ?: "Clara rejected this change",
				(payload?.get("ifMatch") as? JsonObject)?.keys?.sorted().orEmpty(),
			)
		}

	override fun queuedChanges(operations: Set<String>): List<QueuedChange> =
		(DataSyncService.INSTANCE?.db ?: mirror).outboxForOperations(operations).mapNotNull { item ->
			val target = DataSyncService.INSTANCE?.db ?: mirror
			val payload = MirrorJson.parseObject(item.payload) ?: return@mapNotNull null
			QueuedChange(
				idemKey = item.idemKey,
				operation = item.op,
				payload = resolveRpcProjectionPayload(item.op, payload, target::remoteRpcIdForLocal),
				status = if (item.status == "failed") QueuedChangeStatus.FAILED else QueuedChangeStatus.PENDING,
				attempts = item.attempts,
				error = item.lastError,
			)
		}

	override fun retryFailedChange(idemKey: String): Boolean {
		val changed = (DataSyncService.INSTANCE?.db ?: mirror).retryOutbox(idemKey)
		if (changed) DataSyncService.start(appContext)
		return changed
	}

	override fun discardFailedChange(idemKey: String): Boolean {
		val service = DataSyncService.INSTANCE
		val database = service?.db ?: mirror
		val contactChange = database.outboxItem(idemKey)?.op?.startsWith("phone.contact.") == true
		val changed = database.discardOutbox(idemKey)
		if (changed && contactChange) {
			if (service != null) service.contactAccessChanged() else ClaraBackgroundSync.enqueueCatchUp(appContext)
		}
		return changed
	}

	override fun keepFailedConflict(idemKey: String): Boolean {
		val service = DataSyncService.INSTANCE
		val changed = (service?.db ?: mirror).rebaseFailedEntityConflict(idemKey, java.util.UUID.randomUUID().toString())
		if (changed) runCatching { service?.nudgeWrites() ?: DataSyncService.start(appContext) }
		return changed
	}

	override fun amendFailedConflictWithDraftUpdates(
		op: String,
		payload: JsonObject,
		draftUpdates: Map<String, String?>,
	): ConflictAmendResult {
		val service = DataSyncService.INSTANCE
		val result =
			(service?.db ?: mirror).amendFailedEntityConflictWithDraftUpdates(
				op,
				payload,
				java.util.UUID.randomUUID().toString(),
				draftUpdates,
			)
		if (result == ConflictAmendResult.AMENDED) runCatching { service?.nudgeWrites() ?: DataSyncService.start(appContext) }
		return result
	}

	override fun enqueue(
		op: String,
		payload: JsonObject,
	): Boolean {
		val service = DataSyncService.INSTANCE
		if (service != null) return service.enqueueWrite(op, payload)
		val queued = mirror.enqueueOutbox(op, payload, java.util.UUID.randomUUID().toString())
		if (queued) DataSyncService.start(appContext)
		return queued
	}

	override suspend fun rpc(
		method: String,
		params: JsonObject,
	): JsonElement {
		val live = DataSyncService.INSTANCE
		if (method in PRIVATE_SESSION_RPC_METHODS) {
			if (live == null) error("Clara is offline")
			return live.rpc(method, params)
		}
		if (live != null) {
			val result = runCatching { live.rpc(method, params) }
			result.getOrNull()?.let { return it }
			Log.w("ClaraDataSource", "Live RPC failed: $method", result.exceptionOrNull())
			return resolveRpcFallback(mirror.cachedRpc(method, params), result.exceptionOrNull())
		}
		return resolveRpcFallback(mirror.cachedRpc(method, params), null)
	}

	override suspend fun download(
		remote: RemoteFile,
		expectedSha256: String?,
	): DownloadedFile =
		(DataSyncService.INSTANCE ?: error("Clara is offline")).downloadFile(remote, expectedSha256)

	override suspend fun upload(
		pending: PendingUpload,
		onProgress: (sent: Long, total: Long) -> Unit,
	): UploadResult =
		(DataSyncService.INSTANCE ?: error("Clara is offline")).uploadFile(pending, onProgress)

	override suspend fun cancelUpload(uploadId: String): UploadCancellationOutcome {
		val service = DataSyncService.INSTANCE
		if (service != null) return service.cancelUpload(uploadId)
		val queued = DurableUploadQueue.queueCancellation(LocalUploadStore(appContext), uploadId)
		ClaraBackgroundSync.enqueueCatchUp(appContext)
		return queued
	}

	override fun close() {
		mirror.close()
	}
}

private val PRIVATE_SESSION_RPC_METHODS = setOf("sessions.private", "sessions.public", "sessions.unlock", "sessions.lock")

internal object MirrorJson {
	fun parseObject(value: String): JsonObject? =
		runCatching { kotlinx.serialization.json.Json.parseToJsonElement(value) as? JsonObject }.getOrNull()
}

internal fun resolveRpcFallback(
	cached: String?,
	liveFailure: Throwable?,
): JsonElement {
	if (cached != null) {
		runCatching { kotlinx.serialization.json.Json.parseToJsonElement(cached) }.getOrNull()?.let { return it }
	}
	if (liveFailure != null) throw liveFailure
	error("Clara is offline and this view has not been loaded yet")
}
