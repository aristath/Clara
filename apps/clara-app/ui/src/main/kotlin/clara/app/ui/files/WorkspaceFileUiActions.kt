package clara.app.ui.files

import android.content.Context
import android.content.Intent
import android.net.Uri
import clara.app.system.files.DownloadedFile
import clara.app.system.files.LocalUploadStore
import clara.app.system.files.PendingUpload

interface WorkspaceFileUiActions {
	suspend fun stageUpload(
		uri: Uri,
		directory: String,
		overwrite: Boolean,
	): PendingUpload

	suspend fun pendingUploads(): List<PendingUpload>

	suspend fun discardUpload(uploadId: String)

	fun open(download: DownloadedFile)

	fun share(download: DownloadedFile)

	suspend fun export(
		download: DownloadedFile,
		destination: Uri,
	)
}

class AndroidWorkspaceFileUiActions(
	private val context: Context,
) : WorkspaceFileUiActions {
	private val uploads = LocalUploadStore(context)

	override suspend fun stageUpload(uri: Uri, directory: String, overwrite: Boolean): PendingUpload =
		uploads.stageInWorkspace(uri, directory, overwrite)

	override suspend fun pendingUploads(): List<PendingUpload> =
		uploads.pending().filter { it.purpose == clara.app.system.files.UploadPurpose.WORKSPACE }

	override suspend fun discardUpload(uploadId: String) {
		discardStagedUpload(uploads, uploadId)
	}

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
