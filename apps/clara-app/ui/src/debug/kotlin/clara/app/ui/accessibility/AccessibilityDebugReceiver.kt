package clara.app.ui.accessibility

import android.app.NotificationManager
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.util.Base64
import clara.app.system.accessibility.AccessibilityExecutionCoordinator
import clara.app.system.accessibility.AccessibilityPolicyStore
import clara.app.system.accessibility.AccessibilityStartResult
import clara.app.system.accessibility.ClaraAccessibilityService
import clara.app.system.device.PhoneDeviceCommands
import clara.app.system.device.parsePhoneDeviceCommands
import clara.app.system.service.DataSyncService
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
			"live_pair" -> livePair(context, intent.getStringExtra("payload_base64"))
			"live_connection" -> liveConnection()
			"live_pending" -> livePending(context)
			"live_notification" -> liveNotification(context, intent.getStringExtra("command_id"))
			"live_start" -> liveStart(context, intent.getStringExtra("command_id"))
			"live_status" -> liveStatus(context, intent.getStringExtra("command_id"))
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

	private fun liveConnection() {
		val state = DataSyncService.connectionState.value
		resultData = "connected=${state.connected},route=${state.route ?: "none"}"
	}

	private fun livePair(
		context: Context,
		encodedPayload: String?,
	) {
		val payload =
			runCatching {
				String(Base64.decode(requireNotNull(encodedPayload), Base64.DEFAULT), Charsets.UTF_8)
			}.getOrNull()
		val uri = payload?.let(Uri::parse)
		if (uri?.scheme != "clara-pipe" || uri.host != "v3" || uri.getQueryParameter("host") != null) {
			resultData = "error=invalid_pairing_payload"
			return
		}
		context.startActivity(
			Intent(Intent.ACTION_VIEW, uri)
				.setClassName(context.packageName, "clara.app.ui.MainActivity")
				.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
		)
		resultData = "pairing_started=true"
	}

	private fun livePending(context: Context) {
		MirrorDb(context).use { db ->
			val deliveries = db.phoneDeviceCommandDeliveries()
			val command =
				parsePhoneDeviceCommands(db.rows("deviceCommands").values).firstOrNull {
					it.kind == "accessibility_workflow" && deliveries[it.id]?.status == "awaiting"
				}
			resultData = if (command == null) "pending=false" else "pending=true,id=${command.id}"
		}
	}

	private fun liveNotification(
		context: Context,
		commandId: String?,
	) {
		if (commandId.isNullOrBlank()) {
			resultData = "error=missing_command_id"
			return
		}
		val notification =
			context
				.getSystemService(NotificationManager::class.java)
				.activeNotifications
				.firstOrNull { it.tag == "clara:device-command:$commandId" }
		if (notification == null) {
			resultData = "present=false"
			return
		}
		val extras = notification.notification.extras
		resultData =
			"present=true,title=${extras.getString("android.title")},text=${extras.getString("android.text")},subtext=${extras.getString("android.subText")}"
	}

	private fun liveStart(
		context: Context,
		commandId: String?,
	) {
		if (commandId.isNullOrBlank()) {
			resultData = "error=missing_command_id"
			return
		}
		AccessibilityPolicyStore(context).apply {
			clear()
			acceptPrimer()
			setPackageAllowed(TARGET_PACKAGE, true)
		}
		val review = loadAccessibilityReview(context, commandId)
		if (review !is AccessibilityReviewUiState.Ready) {
			resultData = "error=review_unavailable"
			return
		}
		val workflow = review.command.accessibilityWorkflow
		if (
			workflow == null ||
			workflow.userRequest != LIVE_REQUEST ||
			workflow.allowedPackages != listOf(TARGET_PACKAGE) ||
			workflow.steps.size != 3 ||
			review.appLabels[TARGET_PACKAGE] != LIVE_APP_LABEL ||
			review.blockedReason != null
		) {
			resultData = "error=review_mismatch"
			return
		}
		if (!AccessibilityExecutionCoordinator.recordReviewed(context, commandId)) {
			resultData = "error=review_not_recorded"
			return
		}
		resultData =
			when (val result = AccessibilityExecutionCoordinator.startReviewed(context, commandId)) {
				AccessibilityStartResult.Started -> "started=true,request=$LIVE_REQUEST,apps=1,steps=3,label=$LIVE_APP_LABEL"
				is AccessibilityStartResult.Blocked -> "error=${result.message}"
			}
	}

	private fun liveStatus(
		context: Context,
		commandId: String?,
	) {
		if (commandId.isNullOrBlank()) {
			resultData = "error=missing_command_id"
			return
		}
		MirrorDb(context).use { db ->
			val run = db.phoneAccessibilityRun(commandId)
			val audit = db.phoneAccessibilityAudit(commandId)
			resultData =
				"connected=${ClaraAccessibilityService.connected()},status=${run?.status ?: "missing"},step=${run?.stepIndex ?: -1},audit=${audit.joinToString("|") { it.eventType }},last=${audit.lastOrNull()?.detail ?: "none"}"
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
		private const val LIVE_REQUEST = "Perform the external reviewed action"
		private const val LIVE_APP_LABEL = "Clara release smoke"

		private fun command(
			now: Long,
			request: String,
		): String =
			"""{"id":"$COMMAND_ID","kind":"accessibility_workflow","user_request":"$request","allowed_packages":["$TARGET_PACKAGE"],"steps":[{"id":"tap","action":"click","package_name":"$TARGET_PACKAGE","selector":{"text":"Perform reviewed action","class_name":"android.widget.Button"}},{"id":"verify","action":"wait","package_name":"$TARGET_PACKAGE","selector":{"content_description":"Reviewed action complete"},"timeout_ms":10000}],"risk":"ordinary","confirmation_policy":"always","created_at":$now,"expires_at":${now + 60_000}}"""
	}
}
