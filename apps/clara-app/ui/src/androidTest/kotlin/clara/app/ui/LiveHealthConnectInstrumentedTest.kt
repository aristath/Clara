package clara.app.ui

import android.Manifest
import android.app.NotificationManager
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.util.Base64
import androidx.compose.ui.test.junit4.createEmptyComposeRule
import androidx.health.connect.client.HealthConnectClient
import androidx.health.connect.client.records.WeightRecord
import androidx.health.connect.client.request.ReadRecordsRequest
import androidx.health.connect.client.time.TimeRangeFilter
import androidx.test.core.app.ActivityScenario
import androidx.test.core.app.ApplicationProvider
import androidx.test.platform.app.InstrumentationRegistry
import clara.app.system.device.parsePhoneDeviceCommands
import clara.app.system.health.PhoneHealthAccess
import clara.app.system.health.PhoneHealthChangeResult
import clara.app.system.health.PhoneHealthConfiguration
import clara.app.system.health.PhoneHealthWriteCoordinator
import clara.app.system.health.PhoneHealthWriteResult
import clara.app.system.service.ClaraBackgroundSync
import clara.app.system.service.DataSyncService
import clara.app.system.sync.MirrorDb
import clara.app.ui.health.HealthWriteReviewUiState
import clara.app.ui.health.loadHealthWriteReview
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Assume.assumeTrue
import org.junit.Rule
import org.junit.Test
import java.time.Instant

/** Real Android 16 Health Connect and production pipe acceptance. */
class LiveHealthConnectInstrumentedTest {
	@get:Rule
	val compose = createEmptyComposeRule()

	private val context
		get() = ApplicationProvider.getApplicationContext<Context>()
	private val instrumentation
		get() = InstrumentationRegistry.getInstrumentation()
	private val healthClient
		get() = HealthConnectClient.getOrCreate(context)

	@Test
	fun importsExternalOriginAndWritesReviewedClaraRecord() {
		val arguments = InstrumentationRegistry.getArguments()
		val encoded = arguments.getString(ARG_PAIRING_PAYLOAD)
		val externalClientRecordId = arguments.getString(ARG_EXTERNAL_CLIENT_RECORD_ID)
		assumeTrue(
			"Run through scripts/test-live-health-connect.sh",
			!encoded.isNullOrBlank() && !externalClientRecordId.isNullOrBlank(),
		)
		val payload = String(Base64.decode(requireNotNull(encoded), Base64.DEFAULT), Charsets.UTF_8)
		val expectedRoute = arguments.getString(ARG_CONNECTION_ROUTE) ?: "CLOUDFLARE"
		grant(Manifest.permission.POST_NOTIFICATIONS)
		grant("android.permission.health.READ_STEPS")
		grant("android.permission.health.READ_WEIGHT")
		grant("android.permission.health.WRITE_WEIGHT")

		var writtenCommandId: String? = null
		val intent = Intent(Intent.ACTION_VIEW, Uri.parse(payload), context, MainActivity::class.java)
		try {
			ActivityScenario.launch<MainActivity>(intent).use {
				compose.waitUntil(timeoutMillis = PAIRING_TIMEOUT_MS) {
					val state = DataSyncService.connectionState.value
					state.connected && state.route == expectedRoute
				}
				val access = PhoneHealthAccess(context)
				assertEquals(
					PhoneHealthChangeResult.QUEUED,
					runBlocking {
						access.configure(
							PhoneHealthConfiguration(
								enabled = true,
								readTypes = setOf("steps", "weight"),
								writeTypes = setOf("weight"),
								historyDays = 30,
								retentionDays = 365,
							),
						)
					},
				)
				val granted = runBlocking { access.state() }
				assertEquals(setOf("steps", "weight"), granted.effective.readTypes)
				assertEquals(setOf("weight"), granted.effective.writeTypes)
				DataSyncService.INSTANCE?.collectHealthNow() ?: error("The live sync service stopped")

				val firstCommand = awaitHealthWriteCommand(emptySet())
				writtenCommandId = firstCommand.id
				val notification = awaitHealthNotification(firstCommand.id)
				assertEquals("Review health record", notification.notification.extras.getString("android.title"))
				assertEquals("Weight", notification.notification.extras.getString("android.text"))
				assertEquals("Health Connect", notification.notification.extras.getString("android.subText"))
				assertEquals(
					"Unlock to review a phone action",
					notification.notification.publicVersion.extras.getString("android.text"),
				)
				val review = runBlocking { loadHealthWriteReview(context, firstCommand.id) }
				assertTrue(review is HealthWriteReviewUiState.Ready)
				assertEquals(null, (review as HealthWriteReviewUiState.Ready).blockedReason)
				assertEquals("weight", review.request.recordType)
				val result =
					runBlocking {
						PhoneHealthWriteCoordinator.executeReviewed(
							context = context,
							commandId = firstCommand.id,
							reviewedFingerprint = review.fingerprint,
							biometricConfirmedAt = System.currentTimeMillis(),
						)
					}
				assertTrue("The real Health Connect write was blocked: $result", result is PhoneHealthWriteResult.Executed)
				val insertedId = (result as PhoneHealthWriteResult.Executed).recordId
				val written = readClaraWeight(firstCommand.id)
				assertEquals(insertedId, written.metadata.id)
				assertEquals(context.packageName, written.metadata.dataOrigin.packageName)
				assertEquals(74.3, written.weight.inKilograms, 0.000_001)
				DataSyncService.INSTANCE?.collectHealthNow() ?: error("The live sync service stopped")

				// Core creates this second request only after it has observed the
				// Clara-origin record, making the production Pipe a synchronization barrier.
				val barrier = awaitHealthWriteCommand(setOf(firstCommand.id))
				val barrierKilograms = checkNotNull(barrier.healthWrite?.values?.get("kilograms")?.toString()?.toDoubleOrNull())
				assertEquals(75.5, barrierKilograms, 0.000_001)
				assertTrue(PhoneHealthWriteCoordinator.denyReviewed(context, barrier.id))
				awaitOutboxDrained(setOf("phone.device.command.result"))
			}
		} finally {
			writtenCommandId?.let { commandId ->
				runBlocking {
					runCatching {
						healthClient.deleteRecords(
							WeightRecord::class,
							emptyList(),
							listOf("clara-health:$commandId"),
						)
					}
				}
			}
			stopLiveSync()
		}
	}

	/**
	 * Runs after the host revokes step access. Android kills the application when
	 * a runtime permission is revoked, so this must be a fresh instrumentation
	 * process to exercise the same restart boundary a user experiences.
	 */
	@Test
	fun contractsAuthorityAfterPlatformRevocationAndPurgesRetainedCopies() {
		val arguments = InstrumentationRegistry.getArguments()
		assumeTrue(
			"Run through scripts/test-live-health-connect.sh",
			arguments.getString(ARG_REVOCATION_PHASE) == "true",
		)
		val expectedRoute = arguments.getString(ARG_CONNECTION_ROUTE) ?: "CLOUDFLARE"
		grant(Manifest.permission.POST_NOTIFICATIONS)
		grant("android.permission.health.READ_WEIGHT")
		grant("android.permission.health.WRITE_WEIGHT")
		try {
			ActivityScenario.launch(MainActivity::class.java).use {
				compose.waitUntil(timeoutMillis = PAIRING_TIMEOUT_MS) {
					val state = DataSyncService.connectionState.value
					state.connected && state.route == expectedRoute
				}
				val access = PhoneHealthAccess(context)
				val reconciliation = runBlocking { access.reconcile() }
				assertTrue(
					"Unexpected Health Connect reconciliation result: $reconciliation",
					reconciliation == PhoneHealthChangeResult.QUEUED || reconciliation == PhoneHealthChangeResult.UNCHANGED,
				)
				awaitOutboxDrained(setOf("phone.health.configure"))
				val contracted = runBlocking { access.state() }
				assertFalse(contracted.effective.readTypes.contains("steps"))
				assertEquals(setOf("weight"), contracted.effective.readTypes)
				assertNotNull(contracted.lastSyncedAt)

				assertEquals(
					PhoneHealthChangeResult.QUEUED,
					runBlocking { access.deleteRetainedData(setOf("weight")) },
				)
				awaitOutboxDrained(setOf("phone.health.purge"))
				val final = runBlocking { access.state() }
				assertEquals(0, final.pendingChanges)
				assertEquals(0, final.failedChanges)
				assertNotNull(final.lastSyncedAt)
			}
		} finally {
			stopLiveSync()
		}
	}

	private fun grant(permission: String) {
		instrumentation.uiAutomation.grantRuntimePermission(context.packageName, permission)
	}

	private fun awaitHealthWriteCommand(excluded: Set<String>): clara.app.system.device.PhoneDeviceCommand {
		var result: clara.app.system.device.PhoneDeviceCommand? = null
		compose.waitUntil(timeoutMillis = COMMAND_TIMEOUT_MS) {
			MirrorDb(context).use { db ->
				val deliveries = db.phoneDeviceCommandDeliveries()
				result =
					parsePhoneDeviceCommands(db.rows("deviceCommands").values).firstOrNull { command ->
						command.kind == "health_write" && command.id !in excluded && deliveries[command.id]?.status == "awaiting"
					}
			}
			result != null
		}
		return checkNotNull(result)
	}

	private fun awaitHealthNotification(commandId: String): android.service.notification.StatusBarNotification {
		val manager = context.getSystemService(NotificationManager::class.java)
		var result: android.service.notification.StatusBarNotification? = null
		compose.waitUntil(timeoutMillis = COMMAND_TIMEOUT_MS) {
			result = manager.activeNotifications.firstOrNull { it.tag == "clara:device-command:$commandId" }
			result != null
		}
		return checkNotNull(result)
	}

	private fun readClaraWeight(commandId: String): WeightRecord =
		runBlocking {
			val now = Instant.now()
			healthClient
				.readRecords(
					ReadRecordsRequest(
						recordType = WeightRecord::class,
						timeRangeFilter = TimeRangeFilter.between(now.minusSeconds(3_600), now.plusSeconds(300)),
					),
				).records.single { it.metadata.clientRecordId == "clara-health:$commandId" }
		}

	private fun awaitOutboxDrained(operations: Set<String>) {
		DataSyncService.INSTANCE?.nudgeWrites()
		compose.waitUntil(timeoutMillis = WRITE_TIMEOUT_MS) {
			val service = DataSyncService.INSTANCE ?: return@waitUntil false
			service.db.pendingOutbox(limit = 200, now = Long.MAX_VALUE).none { it.op in operations } &&
				service.db.failedOutbox().none { it.op in operations }
		}
	}

	private fun stopLiveSync() {
		DataSyncService.setKeepLiveInBackground(context, false)
		DataSyncService.stopLive(context)
		compose.waitUntil(timeoutMillis = 5_000) { DataSyncService.INSTANCE == null }
		ClaraBackgroundSync.cancel(context)
	}

	private companion object {
		const val ARG_PAIRING_PAYLOAD = "pairingPayloadBase64"
		const val ARG_EXTERNAL_CLIENT_RECORD_ID = "externalClientRecordId"
		const val ARG_CONNECTION_ROUTE = "expectedConnectionRoute"
		const val ARG_REVOCATION_PHASE = "revocationPhase"
		const val PAIRING_TIMEOUT_MS = 4 * 60_000L
		const val COMMAND_TIMEOUT_MS = 240_000L
		const val WRITE_TIMEOUT_MS = 120_000L
	}
}
