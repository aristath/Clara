package clara.app.system.files

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock

data class UploadDrainReport(
	val attempted: Int,
	val completed: Int,
	val failures: List<String>,
)

enum class UploadCancellationState {
	CANCELLED,
	DELETION_PENDING,
	QUEUED,
	COMPLETED,
}

data class UploadCancellationOutcome(
	val state: UploadCancellationState,
	val completed: UploadResult? = null,
)

data class UploadCancellationDrainReport(
	val attempted: Int,
	val cancelled: Int,
	val completed: Int,
	val deletionPending: Int,
	val failures: List<String>,
)

/**
 * Process-wide serialization and crash-safe completion for staged uploads.
 *
 * WorkManager, the foreground pipe, and a visible screen may all notice the
 * same staged file. Only one of them may transfer it. The authenticated result
 * is persisted before staged bytes can be discarded, so a killed process
 * resumes from either the server's upload offset or its completed receipt.
 */
object DurableUploadQueue {
	private val mutex = Mutex()

	/** Serializes a committed local discard against every foreground or background transfer. */
	suspend fun discard(
		store: LocalUploadStore,
		uploadId: String,
	): Boolean = mutex.withLock { store.discard(uploadId) }

	/** Durably queues cancellation without requiring a live Pipe. */
	suspend fun queueCancellation(
		store: LocalUploadStore,
		uploadId: String,
	): UploadCancellationOutcome =
		mutex.withLock {
			val current = store.find(uploadId) ?: throw LocalUploadException("upload_not_found")
			if (current.discardPending) return@withLock UploadCancellationOutcome(UploadCancellationState.DELETION_PENDING)
			current.completedResult?.let {
				return@withLock UploadCancellationOutcome(UploadCancellationState.COMPLETED, UploadResult(uploadId, it))
			}
			store.markCancellationPending(uploadId)
			UploadCancellationOutcome(UploadCancellationState.QUEUED)
		}

	/** Commits intent, resolves the cancel-versus-final-ack race, and persists the result. */
	suspend fun cancel(
		store: LocalUploadStore,
		uploadId: String,
		cancelRemote: suspend () -> UploadResult?,
	): UploadCancellationOutcome =
		mutex.withLock {
			val current = store.find(uploadId) ?: throw LocalUploadException("upload_not_found")
			if (current.discardPending) return@withLock UploadCancellationOutcome(UploadCancellationState.DELETION_PENDING)
			current.completedResult?.let {
				return@withLock UploadCancellationOutcome(UploadCancellationState.COMPLETED, UploadResult(uploadId, it))
			}
			store.markCancellationPending(uploadId)
			resolveCancellation(store, uploadId, cancelRemote)
		}

	/** Resolve every committed cancellation before considering ordinary uploads. */
	suspend fun drainCancellations(
		store: LocalUploadStore,
		cancelRemote: suspend (PendingUpload) -> UploadResult?,
	): UploadCancellationDrainReport =
		mutex.withLock {
			var attempted = 0
			var cancelled = 0
			var completed = 0
			var deletionPending = 0
			val failures = mutableListOf<String>()
			for (pending in store.pending()) {
				if (pending.discardPending) {
					deletionPending += 1
					continue
				}
				if (!pending.cancelPending || pending.completedResult != null) continue
				attempted += 1
				try {
					when (resolveCancellation(store, pending.uploadId) { cancelRemote(pending) }.state) {
						UploadCancellationState.CANCELLED -> cancelled += 1
						UploadCancellationState.DELETION_PENDING -> deletionPending += 1
						UploadCancellationState.COMPLETED -> completed += 1
						UploadCancellationState.QUEUED -> Unit
					}
				} catch (cancelledError: CancellationException) {
					throw cancelledError
				} catch (error: Throwable) {
					failures += "${pending.uploadId}:${error.message ?: error::class.java.simpleName}"
				}
			}
			UploadCancellationDrainReport(attempted, cancelled, completed, deletionPending, failures)
		}

	suspend fun upload(
		store: LocalUploadStore,
		pending: PendingUpload,
		uploader: suspend (PendingUpload) -> UploadResult,
	): UploadResult =
		mutex.withLock {
			val current = store.find(pending.uploadId) ?: throw LocalUploadException("upload_not_found")
			if (current.discardPending) throw LocalUploadException("upload_discard_pending")
			if (current.cancelPending) throw LocalUploadException("upload_cancel_pending")
			current.completedResult?.let { return@withLock UploadResult(current.uploadId, it) }
			val result = uploader(current)
			store.markCompleted(current.uploadId, result.result)
			result
		}

	suspend fun drain(
		store: LocalUploadStore,
		uploader: suspend (PendingUpload) -> UploadResult,
	): UploadDrainReport =
		mutex.withLock {
			store.pruneCompleted(System.currentTimeMillis() - COMPLETED_RECEIPT_RETENTION_MS)
			var attempted = 0
			var completed = 0
			val failures = mutableListOf<String>()
			for (pending in store.pending()) {
				if (pending.completedResult != null || pending.discardPending || pending.cancelPending) continue
				attempted += 1
				try {
					val result = uploader(pending)
					store.markCompleted(pending.uploadId, result.result)
					completed += 1
				} catch (cancelled: CancellationException) {
					throw cancelled
				} catch (error: Throwable) {
					failures += "${pending.uploadId}:${error.message ?: error::class.java.simpleName}"
				}
			}
			UploadDrainReport(attempted, completed, failures)
		}

	private suspend fun resolveCancellation(
		store: LocalUploadStore,
		uploadId: String,
		cancelRemote: suspend () -> UploadResult?,
	): UploadCancellationOutcome {
		val completed = cancelRemote()
		if (completed != null) {
			store.markCompleted(uploadId, completed.result)
			return UploadCancellationOutcome(UploadCancellationState.COMPLETED, completed)
		}
		return if (store.discard(uploadId)) {
			UploadCancellationOutcome(UploadCancellationState.CANCELLED)
		} else {
			UploadCancellationOutcome(UploadCancellationState.DELETION_PENDING)
		}
	}

	private const val COMPLETED_RECEIPT_RETENTION_MS = 7L * 24 * 60 * 60 * 1_000
}
