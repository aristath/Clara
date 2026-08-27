package clara.app.ui.accessibility

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import clara.app.system.accessibility.AccessibilityExecutionCoordinator
import clara.app.system.accessibility.AccessibilityPolicyStore
import clara.app.system.accessibility.AccessibilityStartResult
import clara.app.system.accessibility.ClaraAccessibilityService
import clara.app.system.device.PhoneDeviceCommands
import clara.app.system.sync.MirrorDb

/** Host-driven real-service fixture. This receiver is absent from release builds. */
class AccessibilityDebugReceiver : BroadcastReceiver() {
	override fun onReceive(
		context: Context,
		intent: Intent,
	) {
		when (intent.getStringExtra("op")) {
			"seed" -> seed(context)
			"mutate" -> mutate(context)
			"start" -> start(context)
			"stop" -> { ClaraAccessibilityService.stop(); resultData = "stopping=true" }
			"revoke" -> {
				AccessibilityPolicyStore(context).setPackageAllowed(TARGET_PACKAGE, false)
				resultData = "revoked=true"
			}
			"review" -> {
				context.startActivity(
					Intent()
						.setClassName(context.packageName, "clara.app.ui.accessibility.AccessibilityReviewActivity")
						.setAction(PhoneDeviceCommands.ACTION_APPROVE)
						.putExtra(PhoneDeviceCommands.EXTRA_COMMAND_ID, COMMAND_ID)
						.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
				)
				resultData = "opened=true"
			}
			"status" -> status(context)
			"cleanup" -> cleanup(context)
			else -> resultData = "error=unknown_operation"
		}
	}

	private fun seed(context: Context) {
		val now = System.currentTimeMillis()
		val command = command(now, "Perform the external acceptance action")
		AccessibilityPolicyStore(context).apply {
			acceptPrimer()
			setPackageAllowed(TARGET_PACKAGE, true)
		}
		MirrorDb(context).use { db ->
			db.upsertRows("deviceCommands", mapOf("deviceCommands:$COMMAND_ID" to command))
			db.markPhoneDeviceCommandAwaiting(COMMAND_ID, 0, now)
		}
		AccessibilityExecutionCoordinator.recordReviewed(context, COMMAND_ID)
		resultData = "seeded=true"
	}

	private fun mutate(context: Context) {
		val now = System.currentTimeMillis()
		MirrorDb(context).use { db ->
			db.upsertRows("deviceCommands", mapOf("deviceCommands:$COMMAND_ID" to command(now, "Perform a changed unreviewed action")))
		}
		resultData = "mutated=true"
	}

	private fun start(context: Context) {
		resultData =
			when (val result = AccessibilityExecutionCoordinator.startReviewed(context, COMMAND_ID)) {
				AccessibilityStartResult.Started -> "started=true"
				is AccessibilityStartResult.Blocked -> "error=${result.message}"
			}
	}

	private fun status(context: Context) {
		MirrorDb(context).use { db ->
			val run = db.phoneAccessibilityRun(COMMAND_ID)
			val audit = db.phoneAccessibilityAudit(COMMAND_ID)
			val last = audit.lastOrNull()
			resultData =
				"connected=${ClaraAccessibilityService.connected()},status=${run?.status ?: "missing"},step=${run?.stepIndex ?: -1},audit=${audit.size},last=${last?.eventType ?: "none"}:${last?.detail ?: "none"}"
		}
	}

	private fun cleanup(context: Context) {
		ClaraAccessibilityService.stop()
		AccessibilityPolicyStore(context).clear()
		MirrorDb(context).use { db ->
			db.deleteRows("deviceCommands", listOf("deviceCommands:$COMMAND_ID"))
			db.writableDatabase.delete("phone_device_command_delivery", "command_id = ?", arrayOf(COMMAND_ID))
			db.clearPhoneAccessibilityData()
			db.writableDatabase.delete("outbox", "idem_key = ?", arrayOf("device-command-result-$COMMAND_ID"))
		}
		resultData = "cleaned=true"
	}

	companion object {
		private const val COMMAND_ID = "00000000-0000-4000-8000-000000000051"
		private const val TARGET_PACKAGE = "clara.release.smoke"

		private fun command(
			now: Long,
			request: String,
		): String =
			"""{"id":"$COMMAND_ID","kind":"accessibility_workflow","user_request":"$request","allowed_packages":["$TARGET_PACKAGE"],"steps":[{"id":"tap","action":"click","package_name":"$TARGET_PACKAGE","selector":{"text":"Perform reviewed action","class_name":"android.widget.Button"}},{"id":"verify","action":"wait","package_name":"$TARGET_PACKAGE","selector":{"content_description":"Reviewed action complete"},"timeout_ms":10000}],"risk":"ordinary","confirmation_policy":"always","created_at":$now,"expires_at":${now + 60_000}}"""
	}
}
