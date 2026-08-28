package clara.app.system.automation

import android.Manifest
import android.app.NotificationManager
import android.content.Context
import android.media.AudioManager
import android.os.SystemClock
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import androidx.work.WorkManager
import clara.app.system.identity.DeviceIdentity
import clara.app.system.security.SensitivePayloadCodec
import clara.app.system.sync.MirrorDb
import clara.app.system.sync.payloadObject
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import java.time.Instant
import java.time.ZoneOffset
import java.util.concurrent.TimeUnit
import kotlin.math.roundToInt

@RunWith(AndroidJUnit4::class)
class AutomationLocalRunInstrumentedTest {
	private lateinit var context: Context

	@Before
	fun reset() {
		context = ApplicationProvider.getApplicationContext()
		WorkManager.getInstance(context).cancelAllWork().result.get(5, TimeUnit.SECONDS)
		context.deleteDatabase(MirrorDb.NAME)
		SensitivePayloadCodec.clear(context)
		context.getSystemService(NotificationManager::class.java).cancelAll()
		InstrumentationRegistry.getInstrumentation().uiAutomation.grantRuntimePermission(
			context.packageName,
			Manifest.permission.POST_NOTIFICATIONS,
		)
	}

	@After
	fun clean() {
		WorkManager.getInstance(context).cancelAllWork().result.get(5, TimeUnit.SECONDS)
		context.getSystemService(NotificationManager::class.java).cancelAll()
		context.deleteDatabase(MirrorDb.NAME)
		SensitivePayloadCodec.clear(context)
	}

	@Test
	fun workerExecutesGrantedNotificationAndQueuesItsReport() {
		val rule = grantedRule(cooldownMs = 0)
		val now = System.currentTimeMillis()
		MirrorDb(context).use { db ->
			db.upsertRows(AutomationRepository.RULES_ENTITY, mapOf("automationRules:${rule.id}" to ruleRow(rule)))
			assertTrue(db.enqueueAutomationEvent(event(9, "Worker completed"), now = now))
		}

		val completed = waitForRun(AutomationLocalRunStatus.EXECUTED)
		val notification = waitForNotification("clara:automation:${completed.runId}")
		assertEquals("Worker completed", notification.notification.extras.getString("android.title"))
		assertEquals("Handled by Local notice", notification.notification.extras.getString("android.text"))
		MirrorDb(context).use { db ->
			val report = db.outboxForOperations(setOf(AutomationRepository.OP_LOCAL_RUN)).single()
			assertEquals(completed.runId, report.payloadObject()["run_id"]?.jsonPrimitive?.content)
			assertEquals("executed", report.payloadObject()["status"]?.jsonPrimitive?.content)
		}
	}

	@Test
	fun workerExecutesGrantedBoundedPhoneCommand() {
		val rule = grantedVolumeRule()
		val audio = context.getSystemService(AudioManager::class.java)
		val stream = AudioManager.STREAM_MUSIC
		val original = audio.getStreamVolume(stream)
		val expected =
			audio.getStreamMinVolume(stream) +
				((audio.getStreamMaxVolume(stream) - audio.getStreamMinVolume(stream)) * 0.35).roundToInt()
		try {
			MirrorDb(context).use { db ->
				db.upsertRows(AutomationRepository.RULES_ENTITY, mapOf("automationRules:${rule.id}" to ruleRow(rule)))
				assertTrue(db.enqueueAutomationEvent(event(10, "quiet"), now = System.currentTimeMillis()))
			}
			val completed = waitForRun(AutomationLocalRunStatus.EXECUTED)
			assertEquals(expected, audio.getStreamVolume(stream))
			assertEquals("volume_adjust", completed.result?.get("commandKind")?.jsonPrimitive?.content)
			MirrorDb(context).use { db ->
				assertEquals(
					"executed",
					db.outboxForOperations(setOf(AutomationRepository.OP_LOCAL_RUN)).single().payloadObject()["status"]?.jsonPrimitive?.content,
				)
			}
		} finally {
			audio.setStreamVolume(stream, original, 0)
		}
	}

	@Test
	fun grantedEventRunIsEncryptedDurableIdempotentAndReported() {
		val rule = grantedRule(cooldownMs = 0)
		val firstEvent = event(1, "private trigger")
		lateinit var runId: String
		MirrorDb(context).use { db ->
			db.upsertRows(AutomationRepository.RULES_ENTITY, mapOf("automationRules:${rule.id}" to ruleRow(rule)))
			assertTrue(db.enqueueAutomationEvent(firstEvent, now = 20_000, scheduleLocalExecution = false))
			assertFalse(db.enqueueAutomationEvent(firstEvent, now = 20_001, scheduleLocalExecution = false))
			val queued = db.automationLocalRuns().single()
			runId = queued.runId
			assertEquals(AutomationLocalRunStatus.PENDING, queued.status)
			assertTrue(db.isAutomationLocalRunAuthorized(queued, DeviceIdentity(context).publicKeyBase64))

			val raw =
				db.readableDatabase.rawQuery(
					"SELECT trigger_payload, action_payload FROM automation_local_runs WHERE run_id = ?",
					arrayOf(runId),
				).use { cursor -> cursor.moveToFirst(); cursor.getString(0) to cursor.getString(1) }
			assertTrue(SensitivePayloadCodec.isEncoded(raw.first))
			assertTrue(SensitivePayloadCodec.isEncoded(raw.second))
			assertFalse(raw.first.contains("private trigger"))

			val claimed = db.claimAutomationLocalRun(now = 20_010) ?: error("expected run")
			assertEquals(AutomationLocalRunStatus.EXECUTING, claimed.status)
			val completed =
				db.completeAutomationLocalRun(
					claimed.runId,
					AutomationLocalRunStatus.EXECUTED,
					buildJsonObject { put("notificationId", 42) },
					now = 20_020,
				)
			assertEquals(AutomationLocalRunStatus.EXECUTED, completed.status)
			val report = db.outboxForOperations(setOf(AutomationRepository.OP_LOCAL_RUN)).single()
			assertTrue(report.idemKey.length <= 64)
			assertEquals(runId, report.payloadObject()["run_id"]?.jsonPrimitive?.content)
			assertEquals("executed", report.payloadObject()["status"]?.jsonPrimitive?.content)
		}

		MirrorDb(context).use { reopened ->
			val restored = reopened.automationLocalRuns().single()
			assertEquals(runId, restored.runId)
			assertEquals(42, restored.result?.get("notificationId")?.jsonPrimitive?.content?.toInt())
			val report = reopened.outboxForOperations(setOf(AutomationRepository.OP_LOCAL_RUN)).single()
			reopened.completeOutboxAcknowledgement(AutomationRepository.OP_LOCAL_RUN, report.idemKey)
			assertTrue(reopened.automationLocalRuns().single().reportedAt != null)
			assertTrue(reopened.outboxForOperations(setOf(AutomationRepository.OP_LOCAL_RUN)).isEmpty())
		}
	}

	@Test
	fun interruptedLeaseIsFailedWithoutRepeatingAndRevokedGrantCannotExecute() {
		val rule = grantedRule(cooldownMs = 0)
		MirrorDb(context).use { db ->
			db.upsertRows(AutomationRepository.RULES_ENTITY, mapOf("automationRules:${rule.id}" to ruleRow(rule)))
			db.enqueueAutomationEvent(event(2, "one"), now = 30_000, scheduleLocalExecution = false)
			val claimed = db.claimAutomationLocalRun(now = 30_010) ?: error("expected run")
			assertTrue(db.isAutomationLocalRunAuthorized(claimed, DeviceIdentity(context).publicKeyBase64))
		}

		MirrorDb(context).use { reopened ->
			assertEquals(1, reopened.recoverInterruptedAutomationLocalRuns(now = 30_020))
			val failed = reopened.automationLocalRuns().single()
			assertEquals(AutomationLocalRunStatus.FAILED, failed.status)
			assertTrue(failed.error.orEmpty().contains("not repeated"))
			assertEquals("failed", reopened.outboxForOperations(setOf(AutomationRepository.OP_LOCAL_RUN)).single().payloadObject()["status"]?.jsonPrimitive?.content)

			reopened.upsertRows(AutomationRepository.RULES_ENTITY, mapOf("automationRules:${rule.id}" to ruleRow(rule.copy(localExecution = null))))
			assertFalse(reopened.isAutomationLocalRunAuthorized(failed, DeviceIdentity(context).publicKeyBase64))
		}
	}

	@Test
	fun cooldownCreatesOneAuditableSkippedReportWithoutLeasingAnAction() {
		val rule = grantedRule(cooldownMs = 60_000)
		MirrorDb(context).use { db ->
			db.upsertRows(AutomationRepository.RULES_ENTITY, mapOf("automationRules:${rule.id}" to ruleRow(rule)))
			db.enqueueAutomationEvent(event(3, "first"), now = 40_000, scheduleLocalExecution = false)
			val first = db.claimAutomationLocalRun(now = 40_001) ?: error("expected first run")
			db.completeAutomationLocalRun(first.runId, AutomationLocalRunStatus.EXECUTED, buildJsonObject {}, now = 40_002)
			db.enqueueAutomationEvent(event(4, "second"), now = 40_003, scheduleLocalExecution = false)

			val runs = db.automationLocalRuns()
			assertEquals(listOf(AutomationLocalRunStatus.EXECUTED, AutomationLocalRunStatus.SKIPPED), runs.map { it.status })
			assertEquals("cooldown", runs.last().error)
			assertEquals(null, db.claimAutomationLocalRun(now = 40_004))
			assertEquals(2, db.outboxForOperations(setOf(AutomationRepository.OP_LOCAL_RUN)).size)
		}
	}

	@Test
	fun mirroredCoreRunSuppressesTheSamePhoneActionBeforeExecution() {
		val rule = grantedRule(cooldownMs = 0)
		val source = event(5, "already handled")
		MirrorDb(context).use { db ->
			db.upsertRows(AutomationRepository.RULES_ENTITY, mapOf("automationRules:${rule.id}" to ruleRow(rule)))
			db.enqueueAutomationEvent(source, now = 50_000, scheduleLocalExecution = false)
			val queued = db.claimAutomationLocalRun(now = 50_001) ?: error("expected run")
			assertTrue(db.isAutomationLocalRunAuthorized(queued, DeviceIdentity(context).publicKeyBase64))

			val coreEventId =
				coreAutomationTriggerEventId(
					queued.triggerKind,
					queued.triggerEventId,
					DeviceIdentity(context).publicKeyBase64,
				)
			db.upsertRows(
				AutomationRepository.RUNS_ENTITY,
				mapOf("automationRuns:83000000-0000-4000-8000-000000000001" to runRow(rule, coreEventId)),
			)

			assertFalse(db.isAutomationLocalRunAuthorized(queued, DeviceIdentity(context).publicKeyBase64))
			assertTrue(db.abandonAutomationLocalRun(queued.runId, "Core already handled this event.", now = 50_002))
			assertTrue(db.outboxForOperations(setOf(AutomationRepository.OP_LOCAL_RUN)).isEmpty())
		}
	}

	@Test
	fun scheduledTimeEventIsEncryptedDurableRestoredAndQueuedExactlyOnce() {
		val triggerAt = Instant.parse("2026-08-30T09:00:00Z").toEpochMilli()
		val before = triggerAt - 60_000
		val rule = grantedTimeRule(triggerAt)
		val devicePubkey = DeviceIdentity(context).publicKeyBase64
		MirrorDb(context).use { db ->
			db.upsertRows(AutomationRepository.RULES_ENTITY, mapOf("automationRules:${rule.id}" to ruleRow(rule)))
			val plan = db.localAutomationSchedulePlan(devicePubkey, before)
			assertEquals(listOf(triggerAt), plan.future.map(AutomationLocalEvent::occurredAt))
			val result = db.reconcileAutomationLocalSchedule(plan, devicePubkey, before, scheduleLocalExecution = false)
			assertEquals(triggerAt, result.nextAlarmAt)
			assertEquals(1, result.scheduledEvents)
			val raw =
				db.readableDatabase.rawQuery("SELECT trigger_payload FROM automation_local_schedule", null).use { cursor ->
					cursor.moveToFirst(); cursor.getString(0)
				}
			assertTrue(SensitivePayloadCodec.isEncoded(raw))
			assertFalse(raw.contains("scheduledFor"))
		}

		MirrorDb(context).use { reopened ->
			assertEquals("time:${rule.id}:$triggerAt", reopened.automationLocalScheduleRows().single().eventId)
			val duePlan = reopened.localAutomationSchedulePlan(devicePubkey, triggerAt)
			val fired =
				reopened.reconcileAutomationLocalSchedule(
					duePlan,
					devicePubkey,
					triggerAt,
					scheduleLocalExecution = false,
				)
			assertEquals(1, fired.queuedRuns)
			assertTrue(reopened.automationLocalScheduleRows().isEmpty())
			assertEquals(AutomationLocalRunStatus.PENDING, reopened.automationLocalRuns().single().status)
			val repeated =
				reopened.reconcileAutomationLocalSchedule(
					duePlan,
					devicePubkey,
					triggerAt + 1,
					scheduleLocalExecution = false,
				)
			assertEquals(0, repeated.queuedRuns)
		}
	}

	@Test
	fun schedulerArmsAndroidAlarmAndCancelsItWhenTheGrantIsRevoked() {
		val now = System.currentTimeMillis()
		val triggerAt = (now / 60_000 + 24 * 60) * 60_000
		val rule = grantedTimeRule(triggerAt)
		MirrorDb(context).use { db ->
			db.upsertRows(AutomationRepository.RULES_ENTITY, mapOf("automationRules:${rule.id}" to ruleRow(rule)))
			val scheduled = AutomationLocalScheduler.reconcile(context, db, now, force = true)
			assertEquals(triggerAt, scheduled.nextAlarmAt)
			assertTrue(AutomationLocalScheduler.hasPendingAlarm(context))
			assertFalse(AutomationLocalScheduler.hasSafetyAlarmForTest(context))
			AutomationLocalScheduler.cancel(context)
			assertFalse(AutomationLocalScheduler.hasPendingAlarm(context))
			assertFalse(AutomationLocalScheduler.hasSafetyAlarmForTest(context))
			clara.app.system.notifications.restoreReminderAlarms(context)
			assertTrue(AutomationLocalScheduler.hasPendingAlarm(context))
			assertFalse(AutomationLocalScheduler.hasSafetyAlarmForTest(context))

			db.upsertRows(
				AutomationRepository.RULES_ENTITY,
				mapOf("automationRules:${rule.id}" to ruleRow(rule.copy(localExecution = null))),
			)
			val cancelled = AutomationLocalScheduler.reconcile(context, db, now + 1, force = true)
			assertEquals(null, cancelled.nextAlarmAt)
			assertFalse(AutomationLocalScheduler.hasPendingAlarm(context))
			assertFalse(AutomationLocalScheduler.hasSafetyAlarmForTest(context))
		}
	}

	private fun grantedRule(cooldownMs: Long): AutomationRule {
		val base =
			parseAutomationRule(
				json(
					"""{"id":"81000000-0000-4000-8000-000000000001","name":"Local notice","enabled":true,"scope":"device","trigger":{"kind":"notification","event":"posted","packageNames":["org.example.chat"]},"action":{"kind":"notify","title":"{{event.text}}","body":"Handled by {{rule.name}}"},"authority":"execution","cooldown_ms":$cooldownMs,"retention_days":30,"created_by":"user:user-1","created_at":1,"updated_at":2,"revision":7,"archived_at":null,"last_fired_at":null,"local_execution":null}""",
				),
			) ?: error("expected rule")
		val digest = automationLocalRuleDigest(base, DeviceIdentity(context).publicKeyBase64)
		return base.copy(
			localExecution =
				AutomationLocalGrant(
					"82000000-0000-4000-8000-000000000001",
					base.revision,
					digest,
					10_000,
				),
		)
	}

	private fun grantedTimeRule(triggerAt: Long): AutomationRule {
		val at = Instant.ofEpochMilli(triggerAt).atZone(ZoneOffset.UTC)
		val base =
			parseAutomationRule(
				json(
					"""{"id":"84000000-0000-4000-8000-000000000001","name":"Scheduled notice","enabled":true,"scope":"device","trigger":{"kind":"time","at":{"year":${at.year},"month":${at.monthValue},"day":${at.dayOfMonth},"hour":${at.hour},"minute":${at.minute},"timeZone":"UTC"}},"action":{"kind":"notify","title":"Time","body":"Now"},"authority":"execution","cooldown_ms":0,"retention_days":30,"created_by":"user:user-1","created_at":1,"updated_at":2,"revision":7,"archived_at":null,"last_fired_at":null,"local_execution":null}""",
				),
			) ?: error("expected time rule")
		return base.copy(
			localExecution =
				AutomationLocalGrant(
					"85000000-0000-4000-8000-000000000001",
					base.revision,
					automationLocalRuleDigest(base, DeviceIdentity(context).publicKeyBase64),
					10_000,
				),
		)
	}

	private fun grantedVolumeRule(): AutomationRule {
		val base =
			parseAutomationRule(
				json(
					"""{"id":"86000000-0000-4000-8000-000000000001","name":"Quiet phone","enabled":true,"scope":"device","trigger":{"kind":"notification","event":"posted","packageNames":["org.example.chat"]},"action":{"kind":"phone_command","commandKind":"volume_adjust","payload":{"stream":"media","action":"set","level_percent":35}},"authority":"execution","cooldown_ms":0,"retention_days":30,"created_by":"user:user-1","created_at":1,"updated_at":2,"revision":7,"archived_at":null,"last_fired_at":null,"local_execution":null}""",
				),
			) ?: error("expected volume rule")
		return base.copy(
			localExecution =
				AutomationLocalGrant(
					"87000000-0000-4000-8000-000000000001",
					base.revision,
					automationLocalRuleDigest(base, DeviceIdentity(context).publicKeyBase64),
					10_000,
				),
		)
	}

	private fun ruleRow(rule: AutomationRule): String =
		"""{"id":"${rule.id}","name":"${rule.name}","enabled":${rule.enabled},"scope":"device","trigger":${rule.trigger.value},"action":${rule.action.value},"authority":"${rule.authority.wireValue}","cooldown_ms":${rule.cooldownMs},"retention_days":${rule.retentionDays},"created_by":"${rule.createdBy}","created_at":${rule.createdAt},"updated_at":${rule.updatedAt},"revision":${rule.revision},"archived_at":null,"last_fired_at":null,"local_execution":${rule.localExecution?.let { """{"grant_id":"${it.id}","rule_revision":${it.ruleRevision},"rule_digest":"${it.ruleDigest}","issued_at":${it.issuedAt}}""" } ?: "null"}}"""

	private fun runRow(rule: AutomationRule, triggerEventId: String): String =
		"""{"id":"83000000-0000-4000-8000-000000000001","rule_id":"${rule.id}","rule_name":"${rule.name}","rule_revision":${rule.revision},"scope":"device","trigger_event_id":"$triggerEventId","trigger_kind":"notification","trigger_payload":{"event":"posted"},"action":${rule.action.value},"authority":"execution","status":"executed","created_at":49999,"completed_at":49999,"result":{},"error":null}"""

	private fun event(index: Int, text: String): PhoneAutomationEvent =
		PhoneAutomationEvent(
			id = "71000000-0000-4000-8000-${index.toString().padStart(12, '0')}",
			kind = PhoneAutomationEventKind.NOTIFICATION,
			occurredAt = 10_000L + index,
			observedAt = 10_001L + index,
			payload =
				buildJsonObject {
					put("event", "posted")
					put("packageName", "org.example.chat")
					put("text", text)
				},
			retentionDays = 30,
		)

	private fun waitForRun(status: AutomationLocalRunStatus): AutomationLocalRunRecord {
		val deadline = SystemClock.elapsedRealtime() + 10_000
		do {
			MirrorDb(context).use { db ->
				db.automationLocalRuns().singleOrNull()?.let { run ->
					if (run.status == status) return run
					if (run.status in setOf(AutomationLocalRunStatus.EXECUTED, AutomationLocalRunStatus.FAILED, AutomationLocalRunStatus.SKIPPED)) {
						throw AssertionError("Local automation run reached ${run.status.wireValue}: ${run.error}")
					}
				}
			}
			SystemClock.sleep(25)
		} while (SystemClock.elapsedRealtime() < deadline)
		throw AssertionError("Local automation run did not reach ${status.wireValue}")
	}

	private fun waitForNotification(tag: String): android.service.notification.StatusBarNotification {
		val manager = context.getSystemService(NotificationManager::class.java)
		val deadline = SystemClock.elapsedRealtime() + 5_000
		do {
			manager.activeNotifications.firstOrNull { it.tag == tag }?.let { return it }
			SystemClock.sleep(25)
		} while (SystemClock.elapsedRealtime() < deadline)
		throw AssertionError("Automation notification was not posted")
	}

	private fun json(value: String): JsonObject = Json.parseToJsonElement(value) as JsonObject
}
