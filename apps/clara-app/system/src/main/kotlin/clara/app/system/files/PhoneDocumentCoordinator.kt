package clara.app.system.files

import android.app.Activity
import android.content.Context
import clara.app.system.device.PhoneDeviceCommandEnvelope
import clara.app.system.device.PhoneDeviceCommandResult
import clara.app.system.device.PhoneDeviceCommands
import clara.app.system.service.ClaraBackgroundSync
import clara.app.system.service.DataSyncService
import clara.app.system.sync.MirrorDb
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.delay
import kotlinx.coroutines.withTimeout

data class PreparedPhoneDocument(
	val remote: RemoteFile,
	val download: DownloadedFile,
)

sealed interface PhoneDocumentDownloadResult {
	data class Ready(val document: PreparedPhoneDocument) : PhoneDocumentDownloadResult

	data class Blocked(val message: String) : PhoneDocumentDownloadResult
}

sealed interface PhoneDocumentOpenResult {
	data object Executed : PhoneDocumentOpenResult

	data class Blocked(val message: String) : PhoneDocumentOpenResult
}

/** Owns the reviewed Core-to-phone document boundary; no file is opened before a second local action. */
object PhoneDocumentCoordinator {
	fun command(
		context: Context,
		commandId: String,
	): PhoneDeviceCommandEnvelope? =
		MirrorDb(context.applicationContext).use { PhoneDeviceCommands.envelope(it, commandId) }

	fun denyReviewed(
		context: Context,
		commandId: String,
		now: Long = System.currentTimeMillis(),
	): Boolean {
		val appContext = context.applicationContext
		return MirrorDb(appContext).use { db ->
			val command = PhoneDeviceCommands.envelope(db, commandId)?.command ?: return@use false
			if (command.kind != DOCUMENT_KIND || command.expiresAt <= now) return@use false
			val delivery = db.phoneDeviceCommandDeliveries()[commandId]
			if (delivery?.status != "awaiting" || !db.claimPhoneDeviceCommand(commandId, now)) return@use false
			PhoneDeviceCommands.dismiss(appContext, commandId)
			PhoneDeviceCommands.report(appContext, db, commandId, PhoneDeviceCommandResult("denied", "Declined on this phone."))
			true
		}
	}

	suspend fun downloadReviewed(
		activity: Activity,
		commandId: String,
		reviewedFingerprint: String,
		now: Long = System.currentTimeMillis(),
		download: (suspend (RemoteFile, String?) -> DownloadedFile)? = null,
	): PhoneDocumentDownloadResult {
		val initial = validateAwaiting(activity, commandId, reviewedFingerprint, now)
			?: return PhoneDocumentDownloadResult.Blocked(documentBlockReason(activity, commandId, reviewedFingerprint, now))
		val remote = initial.remoteFile()
		val fetch = download ?: { file, sha256 -> downloadViaPipe(activity.applicationContext, file, sha256) }
		val prepared =
			try {
				PreparedPhoneDocument(remote, fetch(remote, initial.command.documentSha256))
			} catch (cancelled: CancellationException) {
				throw cancelled
			} catch (error: Throwable) {
				return PhoneDocumentDownloadResult.Blocked(error.safeDocumentMessage())
			}
		val current = validateAwaiting(activity, commandId, reviewedFingerprint, System.currentTimeMillis())
			?: return PhoneDocumentDownloadResult.Blocked(
				documentBlockReason(activity, commandId, reviewedFingerprint, System.currentTimeMillis()),
			)
		if (current.remoteFile() != prepared.remote || current.command.documentSha256 != initial.command.documentSha256) {
			return PhoneDocumentDownloadResult.Blocked("This document request changed during download. Ask Clara to prepare it again.")
		}
		return PhoneDocumentDownloadResult.Ready(prepared)
	}

	fun openReviewed(
		activity: Activity,
		commandId: String,
		reviewedFingerprint: String,
		prepared: PreparedPhoneDocument,
		now: Long = System.currentTimeMillis(),
		open: (DownloadedFile) -> Unit,
	): PhoneDocumentOpenResult {
		val envelope = validateAwaiting(activity, commandId, reviewedFingerprint, now)
			?: return PhoneDocumentOpenResult.Blocked(documentBlockReason(activity, commandId, reviewedFingerprint, now))
		if (envelope.remoteFile() != prepared.remote || envelope.command.documentSha256 != prepared.download.sha256.takeIf { envelope.command.documentSha256 != null }) {
			return PhoneDocumentOpenResult.Blocked("This document no longer matches the reviewed download. Download it again.")
		}
		val appContext = activity.applicationContext
		return MirrorDb(appContext).use { db ->
			val current = PhoneDeviceCommands.envelope(db, commandId)
			if (
				current == null || current.fingerprint != reviewedFingerprint || current.command.kind != DOCUMENT_KIND ||
				current.command.expiresAt <= now || current.remoteFile() != prepared.remote
			) {
				return@use PhoneDocumentOpenResult.Blocked("This document request changed or expired before opening.")
			}
			val delivery = db.phoneDeviceCommandDeliveries()[commandId]
			if (delivery?.status != "awaiting" || !db.claimPhoneDeviceCommand(commandId, now)) {
				return@use PhoneDocumentOpenResult.Blocked("This document request was already handled.")
			}
			PhoneDeviceCommands.dismiss(appContext, commandId)
			try {
				open(prepared.download)
				PhoneDeviceCommands.report(
					appContext,
					db,
					commandId,
					PhoneDeviceCommandResult("executed", "Document handed to an Android viewer."),
				)
				PhoneDocumentOpenResult.Executed
			} catch (error: Throwable) {
				val message = error.safeDocumentMessage()
				PhoneDeviceCommands.report(appContext, db, commandId, PhoneDeviceCommandResult("failed", message))
				PhoneDocumentOpenResult.Blocked(message)
			}
		}
	}

	fun releasePrivateConnection(context: Context) {
		val appContext = context.applicationContext
		if (!DataSyncService.keepLiveInBackground(appContext)) {
			DataSyncService.stopLive(appContext)
			if (DataSyncService.hasPairing(appContext)) ClaraBackgroundSync.enqueueCatchUp(appContext)
		}
	}

	private suspend fun downloadViaPipe(
		context: Context,
		remote: RemoteFile,
		expectedSha256: String?,
	): DownloadedFile {
		DataSyncService.start(context)
		val service =
			withTimeout(CONNECTION_TIMEOUT_MS) {
				while (true) {
					DataSyncService.INSTANCE?.takeIf { DataSyncService.connectionState.value.connected }?.let { return@withTimeout it }
					delay(100)
				}
				error("Clara is offline")
			}
		return service.downloadFile(remote, expectedSha256)
	}

	private fun validateAwaiting(
		activity: Activity,
		commandId: String,
		reviewedFingerprint: String,
		now: Long,
	): PhoneDeviceCommandEnvelope? {
		if (!activity.isVisibleAndFocused()) return null
		val envelope = command(activity, commandId) ?: return null
		val command = envelope.command
		if (
			command.kind != DOCUMENT_KIND || command.confirmationPolicy != "always" ||
			envelope.fingerprint != reviewedFingerprint || command.expiresAt <= now
		) return null
		runCatching { envelope.remoteFile() }.getOrNull() ?: return null
		val pending = MirrorDb(activity.applicationContext).use {
			it.phoneDeviceCommandDeliveries()[commandId]?.status == "awaiting"
		}
		return envelope.takeIf { pending }
	}

	private fun documentBlockReason(
		activity: Activity,
		commandId: String,
		reviewedFingerprint: String,
		now: Long,
	): String {
		if (!activity.isVisibleAndFocused()) return "Keep Clara visible and unlocked while reviewing this document."
		val envelope = command(activity, commandId) ?: return "This document request is no longer available."
		if (envelope.command.expiresAt <= now) return "This document request expired. Ask Clara to prepare it again."
		if (envelope.fingerprint != reviewedFingerprint) return "This document request changed after review. Ask Clara to prepare it again."
		return "This document request was already handled or is invalid."
	}

	private fun PhoneDeviceCommandEnvelope.remoteFile(): RemoteFile {
		val source =
			when (command.documentSource) {
				"workspace" -> RemoteFileSource.WORKSPACE
				"asset" -> RemoteFileSource.ASSET
				else -> error("Invalid document source")
			}
		return RemoteFile(source, checkNotNull(command.documentKey))
	}

	private fun Activity.isVisibleAndFocused(): Boolean =
		!isFinishing && !isDestroyed && hasWindowFocus() && window.decorView.isShown

	private fun Throwable.safeDocumentMessage(): String =
		when (this) {
			is FileTransferException ->
				when (reason) {
					"asset_not_found", "file_not_found", "path_required" -> "This document is no longer available in Clara."
					"file_too_large", "invalid_file_size" -> "This document exceeds Clara's 512 MB phone-download limit."
					else -> "Clara could not verify this document. Download it again."
				}
			is SecurityException -> "Android refused to open this verified document."
			is IllegalStateException -> message.orEmpty().take(240).ifBlank { "Android could not open this document." }
			else -> "Clara could not download this document over the private connection. Try again."
		}

	private const val DOCUMENT_KIND = "document_open"
	private const val CONNECTION_TIMEOUT_MS = 60_000L
}
