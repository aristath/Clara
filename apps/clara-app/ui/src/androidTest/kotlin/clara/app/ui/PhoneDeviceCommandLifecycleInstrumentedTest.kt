package clara.app.ui

import android.app.NotificationManager
import android.content.Context
import android.content.Intent
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import clara.app.system.device.PhoneDeviceCommands
import clara.app.system.device.destinationIntent
import clara.app.system.device.parsePhoneDeviceCommands
import clara.app.system.sync.MirrorDb
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class PhoneDeviceCommandLifecycleInstrumentedTest {
	private val target: Context = ApplicationProvider.getApplicationContext()
	private val instrumentation = InstrumentationRegistry.getInstrumentation()

	@Before
	fun prepare() {
		shell("pm grant ${target.packageName} android.permission.POST_NOTIFICATIONS")
		clearState()
	}

	@After
	fun clean() = clearState()

	@Test
	fun messageAndCallIntentsContainOnlyValidatedStandardHandoffs() {
		val message = parsePhoneDeviceCommands(listOf(messageRow(MESSAGE_ID).toString())).single()
		val messageIntent = destinationIntent(message)
		assertEquals(Intent.ACTION_SENDTO, messageIntent.action)
		assertEquals("smsto", messageIntent.data?.scheme)
		assertEquals("+306900000000", messageIntent.data?.schemeSpecificPart)
		assertEquals("Dinner at eight?", messageIntent.getStringExtra("sms_body"))
		assertEquals(null, messageIntent.component)

		val call = parsePhoneDeviceCommands(listOf(callRow(CALL_ID).toString())).single()
		val callIntent = destinationIntent(call)
		assertEquals(Intent.ACTION_DIAL, callIntent.action)
		assertEquals("tel", callIntent.data?.scheme)
		assertEquals("+306900000000", callIntent.data?.schemeSpecificPart)
		assertEquals(null, callIntent.component)
	}

	@Test
	fun denyAndApproveAreDurableExplicitDecisions() {
		val manager = target.getSystemService(NotificationManager::class.java)
		MirrorDb(target).use { db ->
			db.replaceRows("deviceCommands", mapOf("deviceCommands:$MESSAGE_ID" to messageRow(MESSAGE_ID).toString()))
			assertTrue(PhoneDeviceCommands.reconcile(target, db) >= 1)
		}
		val messageConfirmation = manager.activeNotifications.first { it.tag == "clara:device-command:$MESSAGE_ID" }
		assertEquals("Compose message", messageConfirmation.notification.extras.getString("android.title"))
		assertEquals(2, messageConfirmation.notification.actions.size)
		messageConfirmation.notification.actions.first().actionIntent.send()
		waitForResult(MESSAGE_ID, "denied")
		assertTrue(manager.activeNotifications.none { it.tag == "clara:device-command:$MESSAGE_ID" })

		MirrorDb(target).use { db ->
			db.replaceRows(
				"deviceCommands",
				mapOf("deviceCommands:$MESSAGE_APPROVE_ID" to messageRow(MESSAGE_APPROVE_ID).toString()),
			)
			assertTrue(PhoneDeviceCommands.reconcile(target, db) >= 1)
		}
		val approvedMessage = manager.activeNotifications.first { it.tag == "clara:device-command:$MESSAGE_APPROVE_ID" }
		approvedMessage.notification.actions.last().actionIntent.send()
		waitForResult(MESSAGE_APPROVE_ID, "executed")
		assertTrue(manager.activeNotifications.none { it.tag == "clara:device-command:$MESSAGE_APPROVE_ID" })

		MirrorDb(target).use { db ->
			db.replaceRows("deviceCommands", mapOf("deviceCommands:$CALL_ID" to callRow(CALL_ID).toString()))
			assertTrue(PhoneDeviceCommands.reconcile(target, db) >= 1)
		}
		val callConfirmation = manager.activeNotifications.first { it.tag == "clara:device-command:$CALL_ID" }
		assertEquals("Prepare call", callConfirmation.notification.extras.getString("android.title"))
		callConfirmation.notification.actions.last().actionIntent.send()
		waitForResult(CALL_ID, "executed")
		assertTrue(manager.activeNotifications.none { it.tag == "clara:device-command:$CALL_ID" })
	}

	@Test
	fun expiryInterruptionAndMissingNotificationNeverReplayAnAction() {
		val manager = target.getSystemService(NotificationManager::class.java)
		val expiredId = "82bd357a-4db0-4269-b30f-ab455cba32c1"
		val interruptedId = "a8f0098e-6e46-40c7-badc-d528c0d9176d"
		MirrorDb(target).use { db ->
			db.replaceRows(
				"deviceCommands",
				mapOf(
					"deviceCommands:$expiredId" to callRow(expiredId, System.currentTimeMillis() - 1).toString(),
					"deviceCommands:$interruptedId" to callRow(interruptedId).toString(),
				),
			)
			db.markPhoneDeviceCommandAwaiting(interruptedId, 99_001)
			assertTrue(db.claimPhoneDeviceCommand(interruptedId))
			PhoneDeviceCommands.reconcile(target, db)
		}
		waitForResult(expiredId, "expired")
		waitForResult(interruptedId, "failed")

		val restoreId = "0edb6db4-b2ba-4be5-85ec-e35167147210"
		MirrorDb(target).use { db ->
			db.replaceRows("deviceCommands", mapOf("deviceCommands:$restoreId" to callRow(restoreId).toString()))
			PhoneDeviceCommands.reconcile(target, db)
		}
		val original = manager.activeNotifications.firstOrNull { it.tag == "clara:device-command:$restoreId" }
		assertNotNull(original)
		manager.cancel("clara:device-command:$restoreId", original!!.id)
		MirrorDb(target).use { db -> PhoneDeviceCommands.reconcile(target, db) }
		assertTrue(manager.activeNotifications.any { it.tag == "clara:device-command:$restoreId" })
		assertFalse(resultExists(restoreId))
	}

	@Test
	fun removedCoreCommandMakesAnOldConfirmationInert() {
		val manager = target.getSystemService(NotificationManager::class.java)
		val removedId = "7d68f9fd-df9b-4f74-826d-5d2ab5358bf5"
		MirrorDb(target).use { db ->
			db.replaceRows("deviceCommands", mapOf("deviceCommands:$removedId" to callRow(removedId).toString()))
			PhoneDeviceCommands.reconcile(target, db)
		}
		val staleAction =
			manager.activeNotifications
				.first { it.tag == "clara:device-command:$removedId" }
				.notification.actions.last().actionIntent
		MirrorDb(target).use { it.replaceRows("deviceCommands", emptyMap()) }
		staleAction.send()

		val deadline = System.currentTimeMillis() + 2_000
		while (manager.activeNotifications.any { it.tag == "clara:device-command:$removedId" } && System.currentTimeMillis() < deadline) {
			Thread.sleep(25)
		}
		assertTrue(manager.activeNotifications.none { it.tag == "clara:device-command:$removedId" })
		assertFalse(resultExists(removedId))
		assertTrue(MirrorDb(target).use { removedId !in it.phoneDeviceCommandDeliveries() })
	}

	private fun messageRow(id: String) =
		buildJsonObject {
			put("id", id)
			put("kind", "message_compose")
			put("recipient", "+306900000000")
			put("body", "Dinner at eight?")
			put("created_at", System.currentTimeMillis())
			put("expires_at", System.currentTimeMillis() + 60_000)
		}

	private fun callRow(
		id: String,
		expiresAt: Long = System.currentTimeMillis() + 60_000,
	) = buildJsonObject {
		put("id", id)
		put("kind", "call_prepare")
		put("phone_number", "+306900000000")
		put("created_at", System.currentTimeMillis())
		put("expires_at", expiresAt)
	}

	private fun waitForResult(
		commandId: String,
		status: String,
	) {
		val deadline = System.currentTimeMillis() + 5_000
		do {
			if (resultExists(commandId, status)) return
			Thread.sleep(25)
		} while (System.currentTimeMillis() < deadline)
		throw AssertionError("No $status result for $commandId")
	}

	private fun resultExists(
		commandId: String,
		status: String? = null,
	): Boolean =
		MirrorDb(target).use { db ->
			db.pendingOutbox(limit = 200).any { row ->
				if (row.op != "phone.device.command.result") return@any false
				val payload = row.payloadObject()
				payload["id"]?.jsonPrimitive?.content == commandId &&
					(status == null || payload["status"]?.jsonPrimitive?.content == status)
			}
		}

	private fun MirrorDb.OutboxItem.payloadObject() =
		kotlinx.serialization.json.Json.parseToJsonElement(payload).jsonObject

	private fun clearState() {
		target.getSystemService(NotificationManager::class.java).cancelAll()
		MirrorDb(target).use { db ->
			db.writableDatabase.delete("mirror", "entity = ?", arrayOf("deviceCommands"))
			db.writableDatabase.delete("phone_device_command_delivery", null, null)
			db.writableDatabase.delete("outbox", "op = ?", arrayOf("phone.device.command.result"))
		}
	}

	private fun shell(command: String): String =
		instrumentation.uiAutomation.executeShellCommand(command).use { descriptor ->
			java.io.FileInputStream(descriptor.fileDescriptor).bufferedReader().readText()
		}

	private companion object {
		const val MESSAGE_ID = "38a6bfa7-bd6c-4d44-9e96-94151e9b2e72"
		const val MESSAGE_APPROVE_ID = "40358011-c901-4a42-bdca-b9173f868415"
		const val CALL_ID = "41a43152-d07a-4e1b-b30f-4e378535a12e"
	}
}
