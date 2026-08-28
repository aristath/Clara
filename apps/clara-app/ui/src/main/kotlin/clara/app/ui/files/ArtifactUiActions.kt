package clara.app.ui.files

import android.content.Context
import android.content.Intent
import android.graphics.BitmapFactory
import android.net.Uri
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.asImageBitmap
import clara.app.system.files.DownloadedFile
import clara.app.system.files.LocalUploadStore
import clara.app.system.files.PendingUpload
import clara.app.system.files.RemoteFileSource
import clara.app.system.files.UploadPurpose
import clara.app.ui.screens.previewSampleSize
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

interface ArtifactUiActions {
	suspend fun stageUpload(uri: Uri): PendingUpload
	suspend fun pendingUploads(): List<PendingUpload>
	suspend fun discardUpload(uploadId: String)
	suspend fun decodePreview(download: DownloadedFile): ImageBitmap?
	fun open(download: DownloadedFile)
	fun share(download: DownloadedFile)
	suspend fun export(download: DownloadedFile, destination: Uri)
}

class AndroidArtifactUiActions(
	private val context: Context,
) : ArtifactUiActions {
	private val uploads = LocalUploadStore(context)

	override suspend fun stageUpload(uri: Uri): PendingUpload =
		uploads.stage(uri, RemoteFileSource.ASSET)

	override suspend fun pendingUploads(): List<PendingUpload> =
		uploads.pending().filter { it.source == RemoteFileSource.ASSET && it.purpose == UploadPurpose.ARTIFACT }

	override suspend fun discardUpload(uploadId: String) {
		discardStagedUpload(uploads, uploadId)
	}

	override suspend fun decodePreview(download: DownloadedFile): ImageBitmap? =
		ArtifactPreviewDecoder.decode(download)

	override fun open(download: DownloadedFile) {
		context.startActivity(VerifiedFileActions.openIntent(context, download))
	}

	override fun share(download: DownloadedFile) {
		context.startActivity(Intent.createChooser(VerifiedFileActions.shareIntent(context, download), "Share ${download.displayName}"))
	}

	override suspend fun export(download: DownloadedFile, destination: Uri) {
		VerifiedFileActions.export(context, download, destination)
	}
}

object ArtifactPreviewDecoder {
	suspend fun decode(
		download: DownloadedFile,
		maxDimension: Int = 1024,
	): ImageBitmap? =
		withContext(Dispatchers.IO) {
			val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
			BitmapFactory.decodeFile(download.file.path, bounds)
			if (bounds.outWidth <= 0 || bounds.outHeight <= 0) return@withContext null
			val options = BitmapFactory.Options().apply {
				inSampleSize = previewSampleSize(bounds.outWidth, bounds.outHeight, maxDimension)
				inPreferredConfig = android.graphics.Bitmap.Config.ARGB_8888
			}
			BitmapFactory.decodeFile(download.file.path, options)?.asImageBitmap()
		}
}
