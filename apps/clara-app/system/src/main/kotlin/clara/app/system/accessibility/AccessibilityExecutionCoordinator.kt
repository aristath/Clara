package clara.app.system.accessibility

import android.content.Context
import clara.app.system.device.PhoneDeviceCommand
import clara.app.system.device.PhoneDeviceCommandResult
import clara.app.system.device.PhoneDeviceCommands
import clara.app.system.service.ClaraBackgroundSync
import clara.app.system.service.DataSyncService
import clara.app.system.sync.MirrorDb
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.put
import java.nio.charset.StandardCharsets
import java.util.UUID

sealed interface AccessibilityStartResult {
	data object Started : AccessibilityStartResult

	data class Blocked(val message: String) : AccessibilityStartResult
}

object AccessibilityExecutionCoordinator {
	fun command(
		context: Context,
		commandId: String,
	) = MirrorDb(context.applicationContext).use { PhoneDeviceCommands.envelope(it, commandId) }

	fun recordReviewed(
		context: Context,
		commandId: String,
	): Boolean {
		val appContext = context.applicationContext
		return MirrorDb(appContext).use { db ->
			val command = PhoneDeviceCommands.envelope(db, commandId)?.command ?: return@use false
			val workflow = command.accessibilityWorkflow ?: return@use false
			val detail =
				buildJsonObject {
					put("user_request", workflow.userRequest)
					put("risk", workflow.risk.name.lowercase())
					put("apps", buildJsonArray { workflow.allowedPackages.forEach { add(JsonPrimitive(it)) } })
					put(
						"steps",
						buildJsonArray {
							workflow.steps.forEachIndexed { index, step ->
								add(
									buildJsonObject {
										put("index", index)
										put("id", step.id)
										put("action", step.action.name.lowercase())
										put("package_name", step.packageName)
										put("risk", step.risk.name.lowercase())
										step.selector?.let { put("selector_fields", selectorFields(it).joinToString(",")) }
									},
								)
							}
						},
					)
				}
			appendAudit(db, command, "reviewed", detail)
		}
	}

	fun startReviewed(
		context: Context,
		commandId: String,
		biometricConfirmedAt: Long? = null,
		now: Long = System.currentTimeMillis(),
	): AccessibilityStartResult {
		val appContext = context.applicationContext
		if (!ClaraAccessibilityService.connected()) return AccessibilityStartResult.Blocked("Clara's device-control service is not connected. Reopen Android accessibility settings and try again.")
		MirrorDb(appContext).use { db ->
			val envelope = PhoneDeviceCommands.envelope(db, commandId)
				?: return AccessibilityStartResult.Blocked("This workflow is no longer available.")
			val command = envelope.command
			val workflow = command.accessibilityWorkflow
				?: return AccessibilityStartResult.Blocked("This workflow is invalid.")
			if (command.expiresAt <= now) return AccessibilityStartResult.Blocked("This workflow expired. Ask Clara to prepare it again.")
			val policy = AccessibilityPolicyStore(appContext)
			when (val decision = policy.decision(workflow)) {
				AccessibilityAuthorityDecision.Allowed -> Unit
				is AccessibilityAuthorityDecision.Blocked -> return AccessibilityStartResult.Blocked(decision.reason)
			}
			if (workflow.risk == AccessibilityRisk.SENSITIVE && !sensitiveConfirmationIsFresh(now, biometricConfirmedAt, command.expiresAt)) {
				return AccessibilityStartResult.Blocked("Fresh biometric confirmation is required.")
			}
			val delivery = db.phoneDeviceCommandDeliveries()[commandId]
			if (delivery?.status != "awaiting") return AccessibilityStartResult.Blocked("This workflow was already handled or is no longer pending.")
			val fingerprint = policy.authorityFingerprint(envelope.fingerprint)
			if (!db.preparePhoneAccessibilityRun(commandId, fingerprint, biometricConfirmedAt, now)) {
				return AccessibilityStartResult.Blocked("This workflow was already started and cannot be replayed.")
			}
			if (!db.claimPhoneDeviceCommand(commandId, now)) {
				db.finishPhoneAccessibilityRun(commandId, "failed", now)
				return AccessibilityStartResult.Blocked("This workflow changed while it was being confirmed.")
			}
			PhoneDeviceCommands.dismiss(appContext, commandId)
			appendAudit(
				db,
				command,
				"confirmed",
				buildJsonObject {
					put("method", if (workflow.risk == AccessibilityRisk.SENSITIVE) "biometric" else "explicit")
					put("policy_revision", policy.state().revision)
				},
				now,
			)
			if (!ClaraAccessibilityService.request(commandId)) {
				db.finishPhoneAccessibilityRun(commandId, "failed", now)
				appendAudit(db, command, "failed", buildJsonObject { put("reason", "Another workflow is already active.") }, now)
				PhoneDeviceCommands.report(appContext, db, commandId, PhoneDeviceCommandResult("failed", "Another device-control workflow is already active."))
				return AccessibilityStartResult.Blocked("Another device-control workflow is already active.")
			}
			if (DataSyncService.INSTANCE == null) ClaraBackgroundSync.enqueueCatchUp(appContext)
			return AccessibilityStartResult.Started
		}
	}

	private fun appendAudit(
		db: MirrorDb,
		command: PhoneDeviceCommand,
		type: String,
		detail: kotlinx.serialization.json.JsonObject,
		now: Long = System.currentTimeMillis(),
	): Boolean {
		val identity = "${command.id}|$type"
		val eventId = UUID.nameUUIDFromBytes(identity.toByteArray(StandardCharsets.UTF_8)).toString()
		return db.appendPhoneAccessibilityAudit(
			MirrorDb.PhoneAccessibilityAuditEvent(eventId, command.id, eventType = type, occurredAt = now, detail = detail),
		)
	}
}
