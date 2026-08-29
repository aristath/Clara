package clara.app.ui.accessibility

import android.Manifest
import android.app.NotificationManager
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.util.Base64
import androidx.compose.ui.test.junit4.createEmptyComposeRule
import androidx.test.core.app.ActivityScenario
import androidx.test.core.app.ApplicationProvider
import androidx.test.platform.app.InstrumentationRegistry
import androidx.test.uiautomator.By
import androidx.test.uiautomator.UiDevice
import androidx.test.uiautomator.Until
import clara.app.system.accessibility.AccessibilityExecutionCoordinator
import clara.app.system.accessibility.AccessibilityPolicyStore
import clara.app.system.accessibility.AccessibilityStartResult
import clara.app.system.accessibility.ClaraAccessibilityService
import clara.app.system.device.PhoneDeviceCommand
import clara.app.system.device.parsePhoneDeviceCommands
import clara.app.system.service.ClaraBackgroundSync
import clara.app.system.service.DataSyncService
import clara.app.system.sync.MirrorDb
import clara.app.ui.MainActivity
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Assume.assumeTrue
import org.junit.Rule
import org.junit.Test

/** Real Android AccessibilityService and production Tor-pipe acceptance. */
class LiveAccessibilityInstrumentedTest {
	@get:Rule
	val compose = createEmptyComposeRule()

	private val context
		get() = ApplicationProvider.getApplicationContext<Context>()
	private val instrumentation
		get() = InstrumentationRegistry.getInstrumentation()
	private val device
		get() = UiDevice.getInstance(instrumentation)

	@Test
	fun reviewsAndExecutesCoreWorkflowWithCompleteAudit() {
		val arguments = InstrumentationRegistry.getArguments()
		val encoded = arguments.getString(ARG_PAIRING_PAYLOAD)
		assumeTrue(
			"Run through scripts/test-live-accessibility.sh",
			arguments.getString(ARG_LIVE_ACCESSIBILITY) == "true" && !encoded.isNullOrBlank(),
		)
		val payload = String(Base64.decode(requireNotNull(encoded), Base64.DEFAULT), Charsets.UTF_8)
		val expectedRoute = arguments.getString(ARG_CONNECTION_ROUTE) ?: "TOR"
		instrumentation.uiAutomation.grantRuntimePermission(context.packageName, Manifest.permission.POST_NOTIFICATIONS)
		val policy = AccessibilityPolicyStore(context)
		assertTrue(policy.clear())
		assertTrue(policy.acceptPrimer())
		assertTrue(policy.setPackageAllowed(FIXTURE_PACKAGE, true))

		val intent = Intent(Intent.ACTION_VIEW, Uri.parse(payload), context, MainActivity::class.java)
		try {
			compose.waitUntil(timeoutMillis = SERVICE_TIMEOUT_MS) { ClaraAccessibilityService.connected() }
			ActivityScenario.launch<MainActivity>(intent).use {
				compose.waitUntil(timeoutMillis = CONNECTION_TIMEOUT_MS) {
					val state = DataSyncService.connectionState.value
					state.connected && state.route == expectedRoute
				}
				val command = awaitWorkflow()
				assertEquals("Perform the external reviewed action", command.accessibilityWorkflow?.userRequest)
				assertEquals(listOf(FIXTURE_PACKAGE), command.accessibilityWorkflow?.allowedPackages)
				assertEquals(3, command.accessibilityWorkflow?.steps?.size)

				val notification = awaitReviewNotification(command.id)
				assertEquals("Review device control", notification.notification.extras.getString("android.title"))
				assertEquals("Perform the external reviewed action", notification.notification.extras.getString("android.text"))
				assertEquals("Clara device control", notification.notification.extras.getString("android.subText"))

				val review = loadAccessibilityReview(context, command.id)
				assertTrue(review is AccessibilityReviewUiState.Ready)
				assertEquals(null, (review as AccessibilityReviewUiState.Ready).blockedReason)
				assertEquals("Clara release smoke", review.appLabels[FIXTURE_PACKAGE])
				assertTrue(AccessibilityExecutionCoordinator.recordReviewed(context, command.id))
				assertEquals(AccessibilityStartResult.Started, AccessibilityExecutionCoordinator.startReviewed(context, command.id))

				compose.waitUntil(timeoutMillis = WORKFLOW_TIMEOUT_MS) {
					MirrorDb(context).use { db -> db.phoneAccessibilityRun(command.id)?.status == "completed" }
				}
				assertTrue(
					"The separately installed app did not expose the reviewed completion state",
					device.wait(Until.hasObject(By.desc("Reviewed action complete")), 5_000),
				)
				MirrorDb(context).use { db ->
					val audit = db.phoneAccessibilityAudit(command.id)
					val events = audit.map { event -> event.eventType }
					assertTrue(events.containsAll(setOf("reviewed", "confirmed", "started", "observed", "step_started", "step_succeeded", "completed")))
					assertFalse(events.any { event -> event in setOf("blocked", "failed", "stopped") })
					assertEquals(3, audit.count { event -> event.eventType == "step_started" })
					assertEquals(3, audit.count { event -> event.eventType == "step_succeeded" })
				}
				awaitOutboxDrained(setOf("phone.device.command.result", "phone.accessibility.audit"))
			}
		} finally {
			ClaraAccessibilityService.stop()
			policy.clear()
			DataSyncService.setKeepLiveInBackground(context, false)
			DataSyncService.stopLive(context)
			compose.waitUntil(timeoutMillis = 5_000) { DataSyncService.INSTANCE == null }
			ClaraBackgroundSync.cancel(context)
		}
	}

	private fun awaitWorkflow(): PhoneDeviceCommand {
		var result: PhoneDeviceCommand? = null
		compose.waitUntil(timeoutMillis = COMMAND_TIMEOUT_MS) {
			MirrorDb(context).use { db ->
				val deliveries = db.phoneDeviceCommandDeliveries()
				result =
					parsePhoneDeviceCommands(db.rows("deviceCommands").values).firstOrNull { command ->
						command.kind == "accessibility_workflow" && deliveries[command.id]?.status == "awaiting"
					}
			}
			result != null
		}
		return checkNotNull(result)
	}

	private fun awaitReviewNotification(commandId: String): android.service.notification.StatusBarNotification {
		val manager = context.getSystemService(NotificationManager::class.java)
		var result: android.service.notification.StatusBarNotification? = null
		compose.waitUntil(timeoutMillis = COMMAND_TIMEOUT_MS) {
			result = manager.activeNotifications.firstOrNull { notification -> notification.tag == "clara:device-command:$commandId" }
			result != null
		}
		return checkNotNull(result)
	}

	private fun awaitOutboxDrained(operations: Set<String>) {
		DataSyncService.INSTANCE?.nudgeWrites()
		compose.waitUntil(timeoutMillis = WRITE_TIMEOUT_MS) {
			val service = DataSyncService.INSTANCE ?: return@waitUntil false
			service.db.pendingOutbox(limit = 300, now = Long.MAX_VALUE).none { item -> item.op in operations } &&
				service.db.failedOutbox().none { item -> item.op in operations }
		}
	}

	private companion object {
		const val ARG_PAIRING_PAYLOAD = "pairingPayloadBase64"
		const val ARG_CONNECTION_ROUTE = "expectedConnectionRoute"
		const val ARG_LIVE_ACCESSIBILITY = "liveAccessibility"
		const val FIXTURE_PACKAGE = "clara.release.smoke"
		const val SERVICE_TIMEOUT_MS = 15_000L
		const val CONNECTION_TIMEOUT_MS = 180_000L
		const val COMMAND_TIMEOUT_MS = 240_000L
		const val WORKFLOW_TIMEOUT_MS = 30_000L
		const val WRITE_TIMEOUT_MS = 120_000L
	}
}
