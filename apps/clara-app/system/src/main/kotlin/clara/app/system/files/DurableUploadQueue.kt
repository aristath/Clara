package clara.app.system.files

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock

data class UploadDrainReport(
	val attempted: Int,
	val completed: Int,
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

	/** Resolves the cancel-versus-final-ack race and persists a winning server receipt. */
	suspend fun cancel(
		store: LocalUploadStore,
		uploadId: String,
		cancelRemote: suspend () -> UploadResult?,
	): UploadResult? =
		mutex.withLock {
			val current = store.find(uploadId) ?: throw LocalUploadException("upload_not_found")
			if (current.discardPending) return@withLock null
			current.completedResult?.let { return@withLock UploadResult(uploadId, it) }
			val completed = cancelRemote()
			if (completed != null) store.markCompleted(uploadId, completed.result)
			completed
		}

	suspend fun upload(
		store: LocalUploadStore,
		pending: PendingUpload,
		uploader: suspend (PendingUpload) -> UploadResult,
	): UploadResult =
		mutex.withLock {
			val current = store.find(pending.uploadId) ?: throw LocalUploadException("upload_not_found")
			if (current.discardPending) throw LocalUploadException("upload_discard_pending")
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
				if (pending.completedResult != null || pending.discardPending) continue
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

	private const val COMPLETED_RECEIPT_RETENTION_MS = 7L * 24 * 60 * 60 * 1_000
}
