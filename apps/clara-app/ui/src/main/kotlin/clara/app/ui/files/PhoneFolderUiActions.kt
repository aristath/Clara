package clara.app.ui.files

import android.content.ActivityNotFoundException
import android.content.Context
import android.content.Intent
import android.net.Uri
import clara.app.system.files.LinkedPhoneFolder
import clara.app.system.files.LocalUploadStore
import clara.app.system.files.PendingUpload
import clara.app.system.files.PhoneFolderAccess
import clara.app.system.files.PhoneFolderDocument
import clara.app.system.files.PhoneFolderListing
import clara.app.system.files.UploadPurpose

interface PhoneFolderUiActions {
	suspend fun link(uri: Uri, grantedFlags: Int): LinkedPhoneFolder
	suspend fun folders(): List<LinkedPhoneFolder>
	suspend fun unlink(folderId: String)
	suspend fun list(folderId: String, directoryUri: String? = null): PhoneFolderListing
	suspend fun inspect(folderId: String, documentUri: String): PhoneFolderDocument
	suspend fun readText(folderId: String, documentUri: String): String
	suspend fun writeText(folderId: String, documentUri: String, expectedOriginal: String, text: String)
	suspend fun createDirectory(folderId: String, parentUri: String, name: String): PhoneFolderDocument
	suspend fun createTextFile(folderId: String, parentUri: String, name: String, content: String): PhoneFolderDocument
	suspend fun rename(folderId: String, documentUri: String, name: String): PhoneFolderDocument
	suspend fun delete(folderId: String, documentUri: String)
	suspend fun stageUpload(document: PhoneFolderDocument, workspaceDirectory: String): PendingUpload
	suspend fun pendingUploads(): List<PendingUpload>
	suspend fun discardUpload(uploadId: String)
	fun open(document: PhoneFolderDocument)
	fun edit(document: PhoneFolderDocument)
	fun share(document: PhoneFolderDocument)
}

class AndroidPhoneFolderUiActions(
	context: Context,
) : PhoneFolderUiActions {
	private val appContext = context.applicationContext
	private val access = PhoneFolderAccess(appContext)
	private val uploads = LocalUploadStore(appContext)

	override suspend fun link(uri: Uri, grantedFlags: Int): LinkedPhoneFolder = access.link(uri, grantedFlags)
	override suspend fun folders(): List<LinkedPhoneFolder> = access.folders()
	override suspend fun unlink(folderId: String) = access.unlink(folderId)
	override suspend fun list(folderId: String, directoryUri: String?): PhoneFolderListing = access.list(folderId, directoryUri)
	override suspend fun inspect(folderId: String, documentUri: String): PhoneFolderDocument = access.inspect(folderId, documentUri)
	override suspend fun readText(folderId: String, documentUri: String): String = access.readText(folderId, documentUri)
	override suspend fun writeText(folderId: String, documentUri: String, expectedOriginal: String, text: String) =
		access.writeText(folderId, documentUri, expectedOriginal, text)
	override suspend fun createDirectory(folderId: String, parentUri: String, name: String): PhoneFolderDocument =
		access.createDirectory(folderId, parentUri, name)
	override suspend fun createTextFile(folderId: String, parentUri: String, name: String, content: String): PhoneFolderDocument =
		access.createTextFile(folderId, parentUri, name, content)
	override suspend fun rename(folderId: String, documentUri: String, name: String): PhoneFolderDocument =
		access.rename(folderId, documentUri, name)
	override suspend fun delete(folderId: String, documentUri: String) = access.delete(folderId, documentUri)
	override suspend fun stageUpload(document: PhoneFolderDocument, workspaceDirectory: String): PendingUpload =
		uploads.stageInWorkspace(Uri.parse(document.uri), workspaceDirectory, purpose = UploadPurpose.PHONE_FOLDER)
	override suspend fun pendingUploads(): List<PendingUpload> =
		uploads.pending().filter { it.purpose == UploadPurpose.PHONE_FOLDER }
	override suspend fun discardUpload(uploadId: String) {
		discardStagedUpload(uploads, uploadId)
	}

	override fun open(document: PhoneFolderDocument) = launch(access.openIntent(document), "No app can open ${document.displayName}")
	override fun edit(document: PhoneFolderDocument) = launch(access.editIntent(document), "No app can edit ${document.displayName}")
	override fun share(document: PhoneFolderDocument) {
		launch(Intent.createChooser(access.shareIntent(document), "Share ${document.displayName}"), "No app can share ${document.displayName}")
	}

	private fun launch(intent: Intent, unavailable: String) {
		intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
		try {
			appContext.startActivity(intent)
		} catch (error: ActivityNotFoundException) {
			throw IllegalStateException(unavailable, error)
		}
	}
}
