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
		chatSessionId: String? = null,
	): PendingUpload

	suspend fun stageVoiceNote(uri: Uri, chatSessionId: String? = null): PendingUpload =
		stageAttachment(uri, "audio/mp4", chatSessionId)

	suspend fun stageMeetingRecording(uri: Uri, filename: String, chatSessionId: String? = null): PendingUpload =
		stageAttachment(uri, "audio/mp4", chatSessionId)

	suspend fun stageScreenRecording(uri: Uri, chatSessionId: String? = null): PendingUpload =
		stageAttachment(uri, "video/mp4", chatSessionId)

	suspend fun pendingUploads(chatSessionId: String? = null): List<PendingUpload>

	suspend fun discardUpload(uploadId: String)

	suspend fun decodePreview(download: DownloadedFile): ImageBitmap?

	fun open(download: DownloadedFile)
}

internal fun usesStillImageAsset(mimeType: String?): Boolean =
	mimeType?.startsWith("image/", ignoreCase = true) == true &&
		!mimeType.equals("image/gif", ignoreCase = true)

class AndroidChatAttachmentUiActions(
	private val context: Context,
) : ChatAttachmentUiActions {
	private val uploads = LocalUploadStore(context)

	override suspend fun stageAttachment(
		uri: Uri,
		declaredMimeType: String?,
		chatSessionId: String?,
	): PendingUpload {
		val mimeType = context.contentResolver.getType(uri) ?: declaredMimeType
		return if (usesStillImageAsset(mimeType)) {
			uploads.stage(uri, RemoteFileSource.ASSET, purpose = UploadPurpose.CHAT, chatSessionId = chatSessionId)
		} else {
			uploads.stageIncomingWorkspace(uri, chatSessionId = chatSessionId)
		}
	}

	override suspend fun stageVoiceNote(uri: Uri, chatSessionId: String?): PendingUpload =
		uploads.stageIncomingWorkspace(
			uri,
			chatContextSource = "android_voice_note",
			transcribeAudio = true,
			declaredMimeType = "audio/mp4",
			transcriptionProfile = AudioTranscriptionProfile.VOICE_NOTE,
			chatSessionId = chatSessionId,
		)

	override suspend fun stageMeetingRecording(uri: Uri, filename: String, chatSessionId: String?): PendingUpload =
		uploads.stageIncomingWorkspace(
			uri,
			chatContextSource = "android_meeting_recording",
			transcribeAudio = true,
			declaredMimeType = "audio/mp4",
			declaredFilename = filename,
			transcriptionProfile = AudioTranscriptionProfile.MEETING,
			chatSessionId = chatSessionId,
		)

	override suspend fun stageScreenRecording(uri: Uri, chatSessionId: String?): PendingUpload =
		uploads.stageIncomingWorkspace(
			uri,
			chatContextSource = "android_screen_recording",
			declaredMimeType = "video/mp4",
			chatSessionId = chatSessionId,
		)

	override suspend fun pendingUploads(chatSessionId: String?): List<PendingUpload> =
		uploads.pending().filter {
			it.purpose == UploadPurpose.CHAT && (!it.chatTargetAssigned || it.chatSessionId == chatSessionId)
		}

	override suspend fun discardUpload(uploadId: String) {
		discardStagedUpload(uploads, uploadId)
	}

	override suspend fun decodePreview(download: DownloadedFile): ImageBitmap? = ArtifactPreviewDecoder.decode(download)

	override fun open(download: DownloadedFile) {
		context.startActivity(VerifiedFileActions.openIntent(context, download))
	}
}
