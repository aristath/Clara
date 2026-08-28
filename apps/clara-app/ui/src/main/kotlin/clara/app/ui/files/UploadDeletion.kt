package clara.app.ui.files

import clara.app.system.files.DurableUploadQueue
import clara.app.system.files.LocalUploadStore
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
