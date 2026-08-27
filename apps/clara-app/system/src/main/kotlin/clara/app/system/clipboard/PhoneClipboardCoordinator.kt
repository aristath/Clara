package clara.app.system.clipboard

import android.app.Activity
import android.content.ClipData
import android.content.ClipDescription
import android.content.ClipboardManager
import android.content.Context
import android.os.PersistableBundle
import clara.app.system.device.PhoneDeviceCommandEnvelope
import clara.app.system.device.PhoneDeviceCommandResult
import clara.app.system.device.PhoneDeviceCommands
import clara.app.system.sync.MirrorDb

data class PhoneClipboardSnapshot(
	val text: String,
	val sensitive: Boolean,
)

sealed interface PhoneClipboardPreviewResult {
	data class Ready(val snapshot: PhoneClipboardSnapshot) : PhoneClipboardPreviewResult

	data class Blocked(val message: String) : PhoneClipboardPreviewResult
}

sealed interface PhoneClipboardExecutionResult {
	data object Executed : PhoneClipboardExecutionResult

	data class Blocked(val message: String) : PhoneClipboardExecutionResult
}

/** Clipboard access is intentionally confined to this foreground, user-driven review boundary. */
object PhoneClipboardCoordinator {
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
			if (command.kind !in CLIPBOARD_KINDS || command.expiresAt <= now) return@use false
			val delivery = db.phoneDeviceCommandDeliveries()[commandId]
			if (delivery?.status != "awaiting" || !db.claimPhoneDeviceCommand(commandId, now)) return@use false
			PhoneDeviceCommands.dismiss(appContext, commandId)
			PhoneDeviceCommands.report(appContext, db, commandId, PhoneDeviceCommandResult("denied", "Declined on this phone."))
			true
		}
	}

	fun previewRead(
		activity: Activity,
		commandId: String,
		reviewedFingerprint: String,
		now: Long = System.currentTimeMillis(),
	): PhoneClipboardPreviewResult {
		val blocked = validateVisibleRead(activity, commandId, reviewedFingerprint, now)
		if (blocked != null) return PhoneClipboardPreviewResult.Blocked(blocked)
		return readCurrentText(activity)
			.fold(
				onSuccess = { PhoneClipboardPreviewResult.Ready(it) },
				onFailure = { PhoneClipboardPreviewResult.Blocked(it.safeClipboardMessage()) },
			)
	}

	fun shareReviewedRead(
		activity: Activity,
		commandId: String,
		reviewedFingerprint: String,
		reviewedText: String,
		now: Long = System.currentTimeMillis(),
	): PhoneClipboardExecutionResult {
		val blocked = validateVisibleRead(activity, commandId, reviewedFingerprint, now)
		if (blocked != null) return PhoneClipboardExecutionResult.Blocked(blocked)
		val current = readCurrentText(activity).getOrElse {
			return PhoneClipboardExecutionResult.Blocked(it.safeClipboardMessage())
		}
		if (current.text != reviewedText) {
			return PhoneClipboardExecutionResult.Blocked("The clipboard changed after review. Review its current contents before sharing.")
		}
		return finishCommand(activity, commandId, reviewedFingerprint, "clipboard_read", now) { db ->
			PhoneDeviceCommands.report(
				activity.applicationContext,
				db,
				commandId,
				PhoneDeviceCommandResult(
					status = "executed",
					message = "Clipboard text shared with Clara.",
					clipboardText = current.text,
				),
			)
		}
	}

	fun copyReviewedWrite(
		activity: Activity,
		commandId: String,
		reviewedFingerprint: String,
		now: Long = System.currentTimeMillis(),
	): PhoneClipboardExecutionResult {
		if (!activity.isVisibleAndFocused()) {
			return PhoneClipboardExecutionResult.Blocked("Keep Clara visible and unlocked while copying this text.")
		}
		val envelope = command(activity, commandId)
			?: return PhoneClipboardExecutionResult.Blocked("This clipboard request is no longer available.")
		val command = envelope.command
		if (
			command.kind != "clipboard_write" || command.confirmationPolicy != "always" ||
			envelope.fingerprint != reviewedFingerprint || command.clipboardText == null || command.clipboardSensitive == null
		) {
			return PhoneClipboardExecutionResult.Blocked("This clipboard request changed after review. Ask Clara to prepare it again.")
		}
		if (command.expiresAt <= now) return PhoneClipboardExecutionResult.Blocked("This clipboard request expired.")
		return finishCommand(activity, commandId, reviewedFingerprint, "clipboard_write", now) { db ->
			val clip = ClipData.newPlainText("Clara", command.clipboardText)
			if (command.clipboardSensitive) {
				clip.description.extras = PersistableBundle().apply {
					putBoolean(ClipDescription.EXTRA_IS_SENSITIVE, true)
				}
			}
			activity.getSystemService(ClipboardManager::class.java).setPrimaryClip(clip)
			PhoneDeviceCommands.report(
				activity.applicationContext,
				db,
				commandId,
				PhoneDeviceCommandResult("executed", "Text copied to the Android clipboard."),
			)
		}
	}

	private fun validateVisibleRead(
		activity: Activity,
		commandId: String,
		reviewedFingerprint: String,
		now: Long,
	): String? {
		if (!activity.isVisibleAndFocused()) return "Keep Clara visible and unlocked while reviewing the clipboard."
		val envelope = command(activity, commandId) ?: return "This clipboard request is no longer available."
		val command = envelope.command
		if (
			command.kind != "clipboard_read" || command.confirmationPolicy != "always" ||
			envelope.fingerprint != reviewedFingerprint
		) return "This clipboard request changed after review. Ask Clara to prepare it again."
		if (command.expiresAt <= now) return "This clipboard request expired."
		val pending = MirrorDb(activity.applicationContext).use {
			it.phoneDeviceCommandDeliveries()[commandId]?.status == "awaiting"
		}
		return if (pending) null else "This clipboard request was already handled."
	}

	private fun finishCommand(
		activity: Activity,
		commandId: String,
		reviewedFingerprint: String,
		expectedKind: String,
		now: Long,
		action: (MirrorDb) -> Unit,
	): PhoneClipboardExecutionResult {
		val appContext = activity.applicationContext
		return MirrorDb(appContext).use { db ->
			val envelope = PhoneDeviceCommands.envelope(db, commandId)
			if (
				envelope == null || envelope.fingerprint != reviewedFingerprint ||
				envelope.command.kind != expectedKind || envelope.command.expiresAt <= now
			) return@use PhoneClipboardExecutionResult.Blocked("This clipboard request changed or expired before confirmation.")
			val delivery = db.phoneDeviceCommandDeliveries()[commandId]
			if (delivery?.status != "awaiting" || !db.claimPhoneDeviceCommand(commandId, now)) {
				return@use PhoneClipboardExecutionResult.Blocked("This clipboard request was already handled.")
			}
			PhoneDeviceCommands.dismiss(appContext, commandId)
			try {
				action(db)
				PhoneClipboardExecutionResult.Executed
			} catch (error: Throwable) {
				val message = error.safeClipboardMessage()
				PhoneDeviceCommands.report(appContext, db, commandId, PhoneDeviceCommandResult("failed", message))
				PhoneClipboardExecutionResult.Blocked(message)
			}
		}
	}

	private fun readCurrentText(context: Context): Result<PhoneClipboardSnapshot> = runCatching {
		val manager = context.getSystemService(ClipboardManager::class.java)
		val description = manager.primaryClipDescription ?: error("The Android clipboard is empty.")
		check(
			description.hasMimeType(ClipDescription.MIMETYPE_TEXT_PLAIN) ||
				description.hasMimeType(ClipDescription.MIMETYPE_TEXT_HTML),
		) { "The current clipboard item is not text." }
		val clip = manager.primaryClip ?: error("The Android clipboard is empty.")
		check(clip.itemCount > 0) { "The Android clipboard is empty." }
		val text = clip.getItemAt(0).text?.toString() ?: error("The current clipboard item is not direct text.")
		check(text.isNotEmpty()) { "The Android clipboard contains no text." }
		check(text.length <= MAX_CLIPBOARD_TEXT) { "The clipboard text is larger than Clara's 32,768-character safety limit." }
		check(text.none { it.code == 127 || it.code < 32 && it !in "\n\r\t" }) {
			"The clipboard text contains unsupported control characters."
		}
		PhoneClipboardSnapshot(
			text = text,
			sensitive = description.extras?.getBoolean(ClipDescription.EXTRA_IS_SENSITIVE, false) == true,
		)
	}

	private fun Activity.isVisibleAndFocused(): Boolean =
		!isFinishing && !isDestroyed && hasWindowFocus() && window.decorView.isShown

	private fun Throwable.safeClipboardMessage(): String =
		when (this) {
			is SecurityException -> "Android denied clipboard access. Keep Clara visible and unlocked, then try again."
			is IllegalStateException -> message.orEmpty().take(240).ifBlank { "Android could not complete the clipboard action." }
			else -> "Android could not complete the clipboard action. ${message.orEmpty().take(160)}".trim()
		}

	private val CLIPBOARD_KINDS = setOf("clipboard_read", "clipboard_write")
	private const val MAX_CLIPBOARD_TEXT = 32_768
}
