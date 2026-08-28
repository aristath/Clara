package clara.app.ui.files

import clara.app.system.files.PendingUpload
import clara.app.system.files.RemoteFileSource
import clara.app.system.files.UploadCancellationOutcome
import clara.app.system.files.UploadCancellationState
import clara.app.system.files.UploadResult
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import java.io.File
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test

class UploadDeletionTest {
	private val pending = PendingUpload(file = File("upload.bin"), source = RemoteFileSource.WORKSPACE, path = "upload.bin")

	@Test
	fun `queued cancellation remains visible and blocked`() {
		val resolution =
			resolveUploadCancellation(
				pending,
				UploadCancellationOutcome(UploadCancellationState.QUEUED),
			)

		assertTrue(resolution.pending!!.cancelPending)
		assertNull(resolution.completed)
		assertEquals("Cancellation saved — Clara will confirm it through Tor when available", resolution.notice)
	}

	@Test
	fun `acknowledged cancellation removes the staged row`() {
		val resolution =
			resolveUploadCancellation(
				pending,
				UploadCancellationOutcome(UploadCancellationState.CANCELLED),
			)

		assertNull(resolution.pending)
		assertEquals("Upload discarded", resolution.notice)
	}

	@Test
	fun `winning publication becomes a replayable completed upload`() {
		val result = buildJsonObject { put("path", "upload.bin") }
		val resolution =
			resolveUploadCancellation(
				pending.copy(cancelPending = true),
				UploadCancellationOutcome(
					UploadCancellationState.COMPLETED,
					UploadResult(pending.uploadId, result),
				),
			)

		assertFalse(resolution.completed!!.cancelPending)
		assertEquals(result, resolution.completed.completedResult)
	}

	@Test
	fun `acknowledged cancellation with failed cleanup can only retry deletion`() {
		val resolution =
			resolveUploadCancellation(
				pending.copy(cancelPending = true),
				UploadCancellationOutcome(UploadCancellationState.DELETION_PENDING),
			)

		assertTrue(resolution.pending!!.discardPending)
		assertFalse(resolution.pending.cancelPending)
		assertEquals(UPLOAD_DISCARD_FAILURE, resolution.error)
	}
}
