package clara.app.ui.files

import android.content.Context
import android.net.Uri
import androidx.compose.ui.graphics.ImageBitmap
import clara.app.system.files.DownloadedFile
import clara.app.system.files.AudioTranscriptionProfile
import clara.app.system.files.LocalUploadStore
import clara.app.system.files.PendingUpload
import clara.app.system.files.RemoteFileSource
import clara.app.system.files.UploadPurpose

interface ChatAttachmentUiActions {
	suspend fun stageAttachment(
		uri: Uri,
		declaredMimeType: String? = null,
	): PendingUpload

	suspend fun stageVoiceNote(uri: Uri): PendingUpload = stageAttachment(uri, "audio/mp4")

	suspend fun stageMeetingRecording(uri: Uri, filename: String): PendingUpload = stageAttachment(uri, "audio/mp4")

	suspend fun stageScreenRecording(uri: Uri): PendingUpload = stageAttachment(uri, "video/mp4")

	suspend fun pendingUploads(): List<PendingUpload>

	suspend fun discardUpload(uploadId: String)

	suspend fun decodePreview(download: DownloadedFile): ImageBitmap?

	fun open(download: DownloadedFile)
}

class AndroidChatAttachmentUiActions(
	private val context: Context,
) : ChatAttachmentUiActions {
	private val uploads = LocalUploadStore(context)

	override suspend fun stageAttachment(
		uri: Uri,
		declaredMimeType: String?,
	): PendingUpload {
		val mimeType = context.contentResolver.getType(uri) ?: declaredMimeType
		return if (mimeType?.startsWith("image/", ignoreCase = true) == true) {
			uploads.stage(uri, RemoteFileSource.ASSET, purpose = UploadPurpose.CHAT)
		} else {
			uploads.stageIncomingWorkspace(uri)
		}
	}

	override suspend fun stageVoiceNote(uri: Uri): PendingUpload =
		uploads.stageIncomingWorkspace(
			uri,
			chatContextSource = "android_voice_note",
			transcribeAudio = true,
			declaredMimeType = "audio/mp4",
			transcriptionProfile = AudioTranscriptionProfile.VOICE_NOTE,
		)

	override suspend fun stageMeetingRecording(uri: Uri, filename: String): PendingUpload =
		uploads.stageIncomingWorkspace(
			uri,
			chatContextSource = "android_meeting_recording",
			transcribeAudio = true,
			declaredMimeType = "audio/mp4",
			declaredFilename = filename,
			transcriptionProfile = AudioTranscriptionProfile.MEETING,
		)

	override suspend fun stageScreenRecording(uri: Uri): PendingUpload =
		uploads.stageIncomingWorkspace(
			uri,
			chatContextSource = "android_screen_recording",
			declaredMimeType = "video/mp4",
		)

	override suspend fun pendingUploads(): List<PendingUpload> =
		uploads.pending().filter { it.purpose == UploadPurpose.CHAT }

	override suspend fun discardUpload(uploadId: String) = uploads.discard(uploadId)

	override suspend fun decodePreview(download: DownloadedFile): ImageBitmap? = ArtifactPreviewDecoder.decode(download)

	override fun open(download: DownloadedFile) {
		context.startActivity(VerifiedFileActions.openIntent(context, download))
	}
}
