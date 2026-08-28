package clara.app.ui.files

import clara.app.system.files.DurableUploadQueue
import clara.app.system.files.LocalUploadStore
import clara.app.system.files.PendingUpload
import clara.app.system.files.UploadCancellationOutcome
import clara.app.system.files.UploadCancellationState
import kotlinx.coroutines.CancellationException

const val UPLOAD_DISCARD_FAILURE = "The private upload could not be deleted. Free storage and retry deletion."

private const val UPLOAD_DISCARD_NOT_COMMITTED =
	"Clara could not preserve the deletion request. The private file remains queued; free storage and try Discard again."

class UploadDiscardPendingException : IllegalStateException(UPLOAD_DISCARD_FAILURE)

private class UploadDiscardNotCommittedException(
	cause: Throwable,
) : IllegalStateException(UPLOAD_DISCARD_NOT_COMMITTED, cause)

internal suspend fun discardStagedUpload(
	store: LocalUploadStore,
	uploadId: String,
) {
	val discarded =
		try {
			DurableUploadQueue.discard(store, uploadId)
		} catch (cancelled: CancellationException) {
			throw cancelled
		} catch (error: Throwable) {
			throw UploadDiscardNotCommittedException(error)
		}
	if (!discarded) throw UploadDiscardPendingException()
}

internal data class UploadCancellationUiResolution(
	val pending: PendingUpload?,
	val completed: PendingUpload? = null,
	val notice: String? = null,
	val error: String? = null,
)

internal fun resolveUploadCancellation(
	pending: PendingUpload,
	outcome: UploadCancellationOutcome,
): UploadCancellationUiResolution =
	when (outcome.state) {
		UploadCancellationState.CANCELLED ->
			UploadCancellationUiResolution(pending = null, notice = "Upload discarded")
		UploadCancellationState.DELETION_PENDING ->
			UploadCancellationUiResolution(
				pending = pending.copy(discardPending = true, cancelPending = false),
				error = UPLOAD_DISCARD_FAILURE,
			)
		UploadCancellationState.QUEUED ->
			UploadCancellationUiResolution(
				pending = pending.copy(cancelPending = true),
				notice = "Cancellation saved — Clara will confirm it through Tor when available",
			)
		UploadCancellationState.COMPLETED -> {
			val result = checkNotNull(outcome.completed) { "Completed cancellation is missing its authenticated result" }
			val completed = pending.copy(completedResult = result.result, cancelPending = false)
			UploadCancellationUiResolution(
				pending = completed,
				completed = completed,
				notice = "Upload finished before cancellation; applying Clara's acknowledged result",
			)
		}
	}
