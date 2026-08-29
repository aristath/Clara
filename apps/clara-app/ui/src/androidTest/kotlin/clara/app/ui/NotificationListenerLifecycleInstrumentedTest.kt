package clara.app.ui

import android.app.NotificationManager
import android.content.Context
import android.os.ParcelFileDescriptor
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import clara.app.system.notifications.NotificationCaptureMode
import clara.app.system.notifications.PhoneNotificationAccess
import clara.app.system.notifications.PhoneNotificationCommands
import clara.app.system.notifications.PhoneNotificationSettings
import clara.app.system.sync.MirrorDb
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class NotificationListenerLifecycleInstrumentedTest {
	private val target: Context = ApplicationProvider.getApplicationContext()
	private val instrumentation = InstrumentationRegistry.getInstrumentation()

	@Before
	fun prepare() {
		setNotificationListenerAccess(granted = true)
		shell("pm grant ${target.packageName} android.permission.POST_NOTIFICATIONS")
		shell("pm grant $FIXTURE_PACKAGE android.permission.POST_NOTIFICATIONS")
		PhoneNotificationSettings(target).setEnabled(false)
		publish("cancel")
		Thread.sleep(250)
		clearNotificationTestState()
		PhoneNotificationSettings(target).apply {
			setEnabled(true)
			setIncludeSensitive(false)
			setIncludeOngoing(false)
			setIncludeSystem(false)
			setAppMode(FIXTURE_PACKAGE, NotificationCaptureMode.INCLUDE)
		}
	}

	@After
	fun clean() {
		PhoneNotificationSettings(target).setEnabled(false)
		publish("cancel")
		Thread.sleep(250)
		clearNotificationTestState()
		setNotificationListenerAccess(granted = false)
	}

	@Test
	fun realAndroidCallbacksPersistPostedUpdatedAndRemovedInOrder() {
		publish("post", "first")
		val posted = waitForRows { rows -> rows.any { it.op == "phone.notification.upsert" && it.payloadObject()["text"]?.jsonPrimitive?.content == "first" } }
		val recordId = posted.firstNotNullOf { row -> row.payloadObject()["id"]?.jsonPrimitive?.content.takeIf { row.payloadObject()["text"]?.jsonPrimitive?.content == "first" } }
		publish("post", "second")
		waitForRows { rows -> rows.any { it.payloadObject()["id"]?.jsonPrimitive?.content == recordId && it.payloadObject()["text"]?.jsonPrimitive?.content == "second" } }
		publish("cancel")
		val rows = waitForRows { values -> values.any { it.op == "phone.notification.remove" && it.payloadObject()["id"]?.jsonPrimitive?.content == recordId } }
		val lifecycleRows = rows.filter { it.payloadObject()["id"]?.jsonPrimitive?.content == recordId }
		val payloads = lifecycleRows.map { it.payloadObject() }

		assertEquals("phone.notification.upsert", lifecycleRows.first().op)
		assertEquals("phone.notification.remove", lifecycleRows.last().op)
		assertEquals("posted", payloads.first()["lifecycle"]?.jsonPrimitive?.content)
		assertEquals("first", payloads[0]["text"]?.jsonPrimitive?.content)
		assertTrue(payloads.drop(1).dropLast(1).any { it["lifecycle"]?.jsonPrimitive?.content == "updated" && it["text"]?.jsonPrimitive?.content == "second" })
		assertTrue(payloads.all { it["id"]?.jsonPrimitive?.content == recordId })
		assertTrue(
			MirrorDb(target).use { db ->
				db.readableDatabase.rawQuery(
					"SELECT COUNT(*) FROM phone_notification_records WHERE record_id = ? AND active = 0",
					arrayOf(recordId),
				).use {
					it.moveToFirst() && it.getInt(0) == 1
				}
			},
		)
	}

	@Test
	fun excludedSensitiveContentStillDiscoversItsSourceForSelectiveConsent() {
		PhoneNotificationSettings(target).setAppMode(FIXTURE_PACKAGE, NotificationCaptureMode.DEFAULT)
		publish("post", "private-message", slot = "sensitive-${System.nanoTime()}", category = "msg")

		val source = waitForSource(FIXTURE_PACKAGE, "clara-listener-test")
		assertEquals("msg", source.category)
		MirrorDb(target).use { db ->
			assertTrue(db.pendingOutbox(limit = 20, now = Long.MAX_VALUE).none { it.payload.contains("private-message") })
			val retained =
				db.readableDatabase.rawQuery(
					"SELECT COUNT(*) FROM phone_notification_records WHERE package_name = ?",
					arrayOf(FIXTURE_PACKAGE),
				).use { cursor -> cursor.moveToFirst(); cursor.getInt(0) }
			assertEquals(0, retained)
		}
	}

	@Test
	fun confirmedCommandInvokesRemoteInputAndReportsThePlatformResult() {
		val slot = "invoke-${System.nanoTime()}"
		publish("post", "command-source", slot = slot)
		val captured = waitForRows { rows -> rows.any { it.op == "phone.notification.upsert" && it.payloadObject()["text"]?.jsonPrimitive?.content == "command-source" } }
		val recordId = captured.firstNotNullOf { row -> row.payloadObject()["id"]?.jsonPrimitive?.content.takeIf { row.payloadObject()["text"]?.jsonPrimitive?.content == "command-source" } }
		publish("post", "command-source-updated", slot = slot)
		waitForRows { rows ->
			rows.any {
				it.op == "phone.notification.upsert" &&
					it.payloadObject()["id"]?.jsonPrimitive?.content == recordId &&
					it.payloadObject()["text"]?.jsonPrimitive?.content == "command-source-updated"
			}
		}
		val commandId = "a8f0098e-6e46-40c7-badc-d528c0d9176d"
		val command =
			buildJsonObject {
				put("id", commandId)
				put("notification_id", recordId)
				put("action", "invoke")
				put("action_id", "0")
				put("input_text", "Approved by Clara")
				put("app_name", "Clara release smoke")
				put("package_name", FIXTURE_PACKAGE)
				put("title", "Lifecycle")
				put("action_title", "Reply")
				put("created_at", System.currentTimeMillis())
				put("expires_at", System.currentTimeMillis() + 60_000)
			}
		MirrorDb(target).use { db ->
			db.replaceRows("phoneCommands", mapOf("phoneCommands:$commandId" to command.toString()))
			assertEquals(1, PhoneNotificationCommands.reconcile(target, db))
		}

		val manager = target.getSystemService(NotificationManager::class.java)
		val confirmation = manager.activeNotifications.first { it.tag == "clara:phone-command:$commandId" }
		assertEquals(2, confirmation.notification.actions.size)
		confirmation.notification.actions.last().actionIntent.send()

		val rows =
			waitForRows { values ->
				val invoked = values.any { it.op == "phone.notification.upsert" && it.payloadObject()["text"]?.jsonPrimitive?.content == "invoked:Approved by Clara" }
				val reported = values.any { row ->
					row.op == "phone.notification.command.result" &&
						row.payloadObject()["id"]?.jsonPrimitive?.content == commandId &&
						row.payloadObject()["status"]?.jsonPrimitive?.content == "executed"
				}
				invoked && reported
			}
		assertTrue(rows.any { it.payloadObject()["text"]?.jsonPrimitive?.content == "invoked:Approved by Clara" })
		assertTrue(manager.activeNotifications.none { it.tag == "clara:phone-command:$commandId" })
	}

	@Test
	fun confirmedCommandsOpenDismissAndSnoozeTheLivePlatformNotification() {
		publish("post", "multi-action-source", slot = "multi-${System.nanoTime()}")
		val firstRecord = recordIdForText("multi-action-source")

		executeConfirmedCommand(
			commandId = "38a6bfa7-bd6c-4d44-9e96-94151e9b2e72",
			recordId = firstRecord,
			action = "open",
		)
		waitForRows { rows ->
			rows.hasCommandResult("38a6bfa7-bd6c-4d44-9e96-94151e9b2e72", "executed") &&
				rows.any { it.op == "phone.notification.upsert" && it.payloadObject()["text"]?.jsonPrimitive?.content == "opened" }
		}

		executeConfirmedCommand(
			commandId = "41a43152-d07a-4e1b-b30f-4e378535a12e",
			recordId = firstRecord,
			action = "dismiss",
		)
		waitForRows { rows ->
			rows.hasCommandResult("41a43152-d07a-4e1b-b30f-4e378535a12e", "executed") &&
				rows.any { it.op == "phone.notification.remove" && it.payloadObject()["id"]?.jsonPrimitive?.content == firstRecord }
		}

		publish("post", "snooze-source", slot = "snooze-${System.nanoTime()}")
		val snoozeRecord = recordIdForText("snooze-source")
		executeConfirmedCommand(
			commandId = "40358011-c901-4a42-bdca-b9173f868415",
			recordId = snoozeRecord,
			action = "snooze",
			snoozeMs = 60_000,
		)
		waitForRows { rows ->
			rows.hasCommandResult("40358011-c901-4a42-bdca-b9173f868415", "executed") &&
				rows.any {
					it.op == "phone.notification.remove" &&
						it.payloadObject()["id"]?.jsonPrimitive?.content == snoozeRecord &&
						it.payloadObject()["reasonName"]?.jsonPrimitive?.content == "snoozed"
				}
		}
	}

	@Test
	fun deniedExpiredAndInterruptedCommandsNeverExecutePlatformActions() {
		publish("post", "deny-source", slot = "deny-${System.nanoTime()}")
		val recordId = recordIdForText("deny-source")
		val deniedId = "358d809c-05e0-4e72-9ec8-479dcc90de5d"
		val deniedCommand = commandRow(deniedId, recordId, "invoke", actionId = "0", inputText = "Never send")
		MirrorDb(target).use { db ->
			db.replaceRows("phoneCommands", mapOf("phoneCommands:$deniedId" to deniedCommand.toString()))
			PhoneNotificationCommands.reconcile(target, db)
		}
		val manager = target.getSystemService(NotificationManager::class.java)
		val confirmation = manager.activeNotifications.first { it.tag == "clara:phone-command:$deniedId" }
		confirmation.notification.actions.first().actionIntent.send()
		val deniedRows = waitForRows { it.hasCommandResult(deniedId, "denied") }
		assertTrue(deniedRows.none { it.payloadObject()["text"]?.jsonPrimitive?.content == "invoked:Never send" })

		val expiredId = "82bd357a-4db0-4269-b30f-ab455cba32c1"
		val interruptedId = "4dfe78cd-1758-4e77-ad63-6d7342053642"
		val expired = commandRow(expiredId, recordId, "open", expiresAt = System.currentTimeMillis() - 1)
		val interrupted = commandRow(interruptedId, recordId, "open")
		MirrorDb(target).use { db ->
			db.replaceRows(
				"phoneCommands",
				mapOf(
					"phoneCommands:$expiredId" to expired.toString(),
					"phoneCommands:$interruptedId" to interrupted.toString(),
				),
			)
			db.markPhoneNotificationCommandAwaiting(interruptedId, 12345)
			assertTrue(db.claimPhoneNotificationCommand(interruptedId))
			PhoneNotificationCommands.reconcile(target, db)
		}
		waitForRows { rows -> rows.hasCommandResult(expiredId, "expired") && rows.hasCommandResult(interruptedId, "failed") }
		assertTrue(manager.activeNotifications.none { it.tag == "clara:phone-command:$expiredId" })
		assertTrue(manager.activeNotifications.none { it.tag == "clara:phone-command:$interruptedId" })
	}

	private fun commandRow(
		commandId: String,
		recordId: String,
		action: String,
		actionId: String? = null,
		inputText: String? = null,
		snoozeMs: Long? = null,
		expiresAt: Long = System.currentTimeMillis() + 60_000,
	) = buildJsonObject {
		put("id", commandId)
		put("notification_id", recordId)
		put("action", action)
		actionId?.let { put("action_id", it) }
		inputText?.let { put("input_text", it) }
		snoozeMs?.let { put("snooze_ms", it) }
		put("app_name", "Clara release smoke")
		put("package_name", FIXTURE_PACKAGE)
		put("title", "Lifecycle")
		put("created_at", System.currentTimeMillis())
		put("expires_at", expiresAt)
	}

	private fun recordIdForText(text: String): String {
		val rows = waitForRows { values ->
			values.any { it.op == "phone.notification.upsert" && it.payloadObject()["text"]?.jsonPrimitive?.content == text }
		}
		return rows.firstNotNullOf { row ->
			row.payloadObject()["id"]?.jsonPrimitive?.content.takeIf {
				row.op == "phone.notification.upsert" && row.payloadObject()["text"]?.jsonPrimitive?.content == text
			}
		}
	}

	private fun executeConfirmedCommand(
		commandId: String,
		recordId: String,
		action: String,
		snoozeMs: Long? = null,
	) {
		val command = commandRow(commandId, recordId, action, snoozeMs = snoozeMs)
		MirrorDb(target).use { db ->
			db.replaceRows("phoneCommands", mapOf("phoneCommands:$commandId" to command.toString()))
			PhoneNotificationCommands.reconcile(target, db)
		}
		val manager = target.getSystemService(NotificationManager::class.java)
		val deadline = System.currentTimeMillis() + 2_000
		var confirmation = manager.activeNotifications.firstOrNull { it.tag == "clara:phone-command:$commandId" }
		while (confirmation == null && System.currentTimeMillis() < deadline) {
			Thread.sleep(25)
			confirmation = manager.activeNotifications.firstOrNull { it.tag == "clara:phone-command:$commandId" }
		}
		val posted = checkNotNull(confirmation) { "Confirmation was not posted for $commandId" }
		posted.notification.actions.last().actionIntent.send()
	}

	private fun List<MirrorDb.OutboxItem>.hasCommandResult(
		commandId: String,
		status: String,
	): Boolean =
		any { row ->
			row.op == "phone.notification.command.result" &&
				row.payloadObject()["id"]?.jsonPrimitive?.content == commandId &&
				row.payloadObject()["status"]?.jsonPrimitive?.content == status
		}

	private fun waitForRows(predicate: (List<MirrorDb.OutboxItem>) -> Boolean): List<MirrorDb.OutboxItem> {
		val deadline = System.currentTimeMillis() + 10_000
		var lastRows = emptyList<MirrorDb.OutboxItem>()
		do {
			val rows = MirrorDb(target).use { it.pendingOutbox(limit = 20, now = Long.MAX_VALUE) }
			lastRows = rows
			if (predicate(rows)) return rows
			Thread.sleep(50)
		} while (System.currentTimeMillis() < deadline)
		error("Timed out waiting for notification lifecycle writes: ${lastRows.map { it.op to it.payload }}")
	}

	private fun waitForSource(
		packageName: String,
		channelId: String,
	): MirrorDb.PhoneNotificationSource {
		val deadline = System.currentTimeMillis() + 10_000
		do {
			val source = MirrorDb(target).use { db ->
				db.phoneNotificationSources().firstOrNull { it.packageName == packageName && it.channelId == channelId }
			}
			if (source != null) return source
			Thread.sleep(50)
		} while (System.currentTimeMillis() < deadline)
		error("Timed out waiting for notification source discovery")
	}

	private fun clearNotificationTestState() {
		MirrorDb(target).use { db ->
			val sql = db.writableDatabase
			sql.beginTransaction()
			try {
				for (table in listOf("outbox", "phone_notification_records", "phone_notification_sources", "phone_notification_command_delivery")) {
					sql.delete(table, null, null)
				}
				sql.delete("mirror", "entity = ?", arrayOf("phoneCommands"))
				sql.setTransactionSuccessful()
			} finally {
				sql.endTransaction()
			}
		}
	}

	private fun MirrorDb.OutboxItem.payloadObject() = Json.parseToJsonElement(payload).jsonObject

	private fun setNotificationListenerAccess(granted: Boolean) {
		val listener = "${target.packageName}/clara.app.system.notifications.ClaraNotificationListenerService"
		val operation = if (granted) "allow_listener" else "disallow_listener"
		shell("cmd notification $operation $listener")
		val deadline = System.currentTimeMillis() + 2_000
		while (PhoneNotificationAccess(target).listenerGranted() != granted && System.currentTimeMillis() < deadline) {
			Thread.sleep(25)
		}
		check(PhoneNotificationAccess(target).listenerGranted() == granted) {
			"Notification-listener access for $listener did not become $granted"
		}
	}

	private fun shell(command: String): String =
		ParcelFileDescriptor.AutoCloseInputStream(instrumentation.uiAutomation.executeShellCommand(command))
			.bufferedReader()
			.use { it.readText() }

	private fun publish(
		op: String,
		text: String? = null,
		slot: String? = null,
		category: String? = null,
	) {
		val textArg = text?.let { " --es text $it" }.orEmpty()
		val slotArg = slot?.let { " --es slot $it" }.orEmpty()
		val categoryArg = category?.let { " --es category $it" }.orEmpty()
		val output = shell("am broadcast -n $FIXTURE_PACKAGE/clara.app.ui.NotificationFixtureReceiver --es op $op$textArg$slotArg$categoryArg")
		check(output.contains("Broadcast completed")) { output }
	}

	companion object {
		private const val FIXTURE_PACKAGE = "clara.app.test"
	}
}
