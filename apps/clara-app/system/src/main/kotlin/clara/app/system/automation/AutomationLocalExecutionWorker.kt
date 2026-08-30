package clara.app.system.automation

import android.content.Context
import android.util.Log
import androidx.work.CoroutineWorker
import androidx.work.ExistingWorkPolicy
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.OutOfQuotaPolicy
import androidx.work.WorkManager
import androidx.work.WorkerParameters
import clara.app.system.device.executeAutomationPhoneCommand
import clara.app.system.identity.DeviceIdentity
import clara.app.system.notifications.ClaraNotifications
import clara.app.system.service.ClaraBackgroundSync
import clara.app.system.service.DataSyncService
import clara.app.system.sync.MirrorDb
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.put

class AutomationLocalExecutionWorker(
	appContext: Context,
	params: WorkerParameters,
) : CoroutineWorker(appContext, params) {
	override suspend fun doWork(): Result {
		var terminalRuns = 0
		var more = false
		MirrorDb(applicationContext).use { db ->
			terminalRuns += db.recoverInterruptedAutomationLocalRuns()
			val devicePubkey = DeviceIdentity(applicationContext).publicKeyBase64
			var processed = 0
			while (processed < MAX_RUNS_PER_WORK) {
				val run = db.claimAutomationLocalRun() ?: break
				processed += 1
				if (!db.isAutomationLocalRunAuthorized(run, devicePubkey)) {
					db.abandonAutomationLocalRun(run.runId, "The local execution grant was revoked before the action began.")
					continue
				}
				val outcome = runCatching { execute(applicationContext, run) }
				outcome.fold(
					onSuccess = { result ->
						db.completeAutomationLocalRun(run.runId, AutomationLocalRunStatus.EXECUTED, result = result)
					},
					onFailure = { error ->
						Log.e(TAG, "Local automation ${run.runId} failed", error)
						db.completeAutomationLocalRun(
							run.runId,
							AutomationLocalRunStatus.FAILED,
							error = error.safeMessage(),
						)
					},
				)
				terminalRuns += 1
			}
			more = db.hasPendingAutomationLocalRuns()
			db.pruneAutomationLocalRuns()
		}
		if (terminalRuns > 0) {
			val live = DataSyncService.INSTANCE
			if (live != null) live.engine.nudgeWrites() else ClaraBackgroundSync.enqueueCatchUp(applicationContext)
		}
		if (more) enqueue(applicationContext)
		return Result.success()
	}

	private fun execute(
		context: Context,
		run: AutomationLocalRunRecord,
	): JsonObject {
		val event = AutomationLocalEvent(run.triggerEventId, run.triggerKind, run.occurredAt, run.triggerPayload)
		return when (run.action.kind) {
			AutomationActionKind.NOTIFY -> {
				val title = run.action.value.text("title") ?: error("The automation notification title is invalid.")
				val body = run.action.value.text("body") ?: error("The automation notification body is invalid.")
				val requestedDestination = run.action.value.text("destination")?.uppercase()
				val destination = requestedDestination?.takeIf(LOCAL_DESTINATIONS::contains) ?: "AUTOMATIONS"
				val notificationId =
					ClaraNotifications.postLocalAutomation(
						context,
						run.runId,
						renderLocalAutomationText(title, run.ruleName, event),
						renderLocalAutomationText(body, run.ruleName, event),
						destination,
					)
				buildJsonObject { put("notificationId", notificationId) }
			}

			AutomationActionKind.PHONE_COMMAND -> {
				val commandKind = run.action.value.text("commandKind") ?: error("The automation phone action is invalid.")
				val payload = run.action.value["payload"] as? JsonObject ?: error("The automation phone action is invalid.")
				val message =
					executeAutomationPhoneCommand(
						context,
						run.runId,
						run.ruleId,
						commandKind,
						payload,
						checkNotNull(run.startedAt),
					)
				buildJsonObject {
					put("commandKind", commandKind)
					put("message", message)
				}
			}

			else -> error("This automation action is not authorized for offline execution.")
		}
	}

	companion object {
		private const val TAG = "ClaraAutomations"
		private const val UNIQUE_WORK = "automation-local-execution"
		private const val MAX_RUNS_PER_WORK = 100
		private val LOCAL_DESTINATIONS =
			setOf("CHAT", "CALENDAR", "TODOS", "AUTOMATIONS", "OVERVIEW", "PROFILE", "FILES", "SETTINGS", "CONNECT", "DIAGNOSTICS")

		fun enqueue(context: Context) {
			val request =
				OneTimeWorkRequestBuilder<AutomationLocalExecutionWorker>()
					.setExpedited(OutOfQuotaPolicy.RUN_AS_NON_EXPEDITED_WORK_REQUEST)
					.build()
			WorkManager.getInstance(context.applicationContext).enqueueUniqueWork(
				UNIQUE_WORK,
				ExistingWorkPolicy.APPEND_OR_REPLACE,
				request,
			)
		}
	}
}

private fun JsonObject.text(key: String): String? =
	(this[key] as? JsonPrimitive)?.contentOrNull?.trim()?.takeIf(String::isNotEmpty)

private fun Throwable.safeMessage(): String =
	message?.trim()?.takeIf(String::isNotEmpty)?.take(1_000) ?: "The phone action failed."
