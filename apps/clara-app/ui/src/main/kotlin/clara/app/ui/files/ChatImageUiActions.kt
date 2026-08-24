package clara.app.ui.files

import android.content.Context
import android.net.Uri
import androidx.compose.ui.graphics.ImageBitmap
import clara.app.system.files.DownloadedFile
import clara.app.system.files.LocalUploadStore
import clara.app.system.files.PendingUpload
import clara.app.system.files.RemoteFileSource
import clara.app.system.files.UploadPurpose

interface ChatImageUiActions {
	suspend fun stageImage(uri: Uri): PendingUpload

	suspend fun pendingUploads(): List<PendingUpload>

	suspend fun discardUpload(uploadId: String)

	suspend fun decodePreview(download: DownloadedFile): ImageBitmap?

	fun open(download: DownloadedFile)
}

class AndroidChatImageUiActions(
	private val context: Context,
) : ChatImageUiActions {
	private val uploads = LocalUploadStore(context)

	override suspend fun stageImage(uri: Uri): PendingUpload =
		uploads.stage(uri, RemoteFileSource.ASSET, purpose = UploadPurpose.CHAT)

	override suspend fun pendingUploads(): List<PendingUpload> =
		uploads.pending().filter { it.source == RemoteFileSource.ASSET && it.purpose == UploadPurpose.CHAT }

	override suspend fun discardUpload(uploadId: String) = uploads.discard(uploadId)

	override suspend fun decodePreview(download: DownloadedFile): ImageBitmap? = ArtifactPreviewDecoder.decode(download)

	override fun open(download: DownloadedFile) {
		context.startActivity(VerifiedFileActions.openIntent(context, download))
	}
}
