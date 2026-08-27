package clara.app.ui.clipboard

import android.content.ClipData
import android.content.ClipDescription
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.os.PersistableBundle
import androidx.test.core.app.ActivityScenario
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import androidx.test.uiautomator.By
import androidx.test.uiautomator.UiDevice
import androidx.test.uiautomator.Until
import clara.app.system.device.PhoneDeviceCommands
import clara.app.system.security.SensitivePayloadCodec
import clara.app.system.sync.MirrorDb
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicReference

@RunWith(AndroidJUnit4::class)
class ClipboardReviewActivityInstrumentedTest {
	private lateinit var context: Context
	private lateinit var clipboard: ClipboardManager
	private lateinit var device: UiDevice

	@Before
	fun prepare() {
		context = ApplicationProvider.getApplicationContext()
		clipboard = context.getSystemService(ClipboardManager::class.java)
		device = UiDevice.getInstance(InstrumentationRegistry.getInstrumentation())
		context.deleteDatabase(MirrorDb.NAME)
		SensitivePayloadCodec.clear(context)
		clipboard.setPrimaryClip(ClipData.newPlainText("test", "before review"))
	}

	@After
	fun clean() {
		context.deleteDatabase(MirrorDb.NAME)
		SensitivePayloadCodec.clear(context)
		clipboard.clearPrimaryClip()
	}

	@Test
	fun readSharesTheExactFocusedPreviewOnlyAfterTheSecondConfirmation() {
		seedRead(READ_ID)
		launch(READ_ID).use {
			assertTrue(device.wait(Until.hasObject(By.text("before review")), TIMEOUT_MS))
			MirrorDb(context).use { db -> assertTrue(db.pendingOutbox().isEmpty()) }
			device.findObject(By.text("Share with Clara")).click()
			assertTrue(device.wait(Until.gone(By.text("Share with Clara")), TIMEOUT_MS))
		}

		MirrorDb(context).use { db ->
			val result = db.pendingOutbox().single { it.op == "phone.device.command.result" }
			val payload = Json.parseToJsonElement(result.payload).jsonObject
			assertEquals("executed", payload.getValue("status").jsonPrimitive.content)
			assertEquals("before review", payload.getValue("clipboard_text").jsonPrimitive.content)
			assertEquals("reported", db.phoneDeviceCommandDeliveries().getValue(READ_ID).status)
		}
	}

	@Test
	fun readRefusesToShareWhenTheClipboardChangesAfterPreview() {
		seedRead(READ_ID)
		launch(READ_ID).use {
			assertTrue(device.wait(Until.hasObject(By.text("before review")), TIMEOUT_MS))
			clipboard.setPrimaryClip(ClipData.newPlainText("test", "changed after review"))
			device.findObject(By.text("Share with Clara")).click()
			assertTrue(device.wait(Until.hasObject(By.textContains("changed after review")), TIMEOUT_MS))
			MirrorDb(context).use { db ->
				assertTrue(db.pendingOutbox().isEmpty())
				assertEquals("awaiting", db.phoneDeviceCommandDeliveries().getValue(READ_ID).status)
			}
		}
	}

	@Test
	fun sensitiveWriteCopiesExactTextWithAndroidsSensitiveMarkerOnlyAfterConfirmation() {
		val exactText = "  secret\nvalue  "
		seedWrite(WRITE_ID, exactText, sensitive = true)
		val observedText = AtomicReference<String?>()
		val observedSensitive = AtomicReference<Boolean?>()
		val changed = CountDownLatch(1)
		val listener =
			ClipboardManager.OnPrimaryClipChangedListener {
				val text = clipboard.primaryClip?.getItemAt(0)?.text?.toString()
				val sensitive = clipboard.primaryClipDescription?.extras?.getBoolean(ClipDescription.EXTRA_IS_SENSITIVE, false)
				if (text == exactText && sensitive == true) {
					observedText.set(text)
					observedSensitive.set(true)
					changed.countDown()
				}
			}
		clipboard.addPrimaryClipChangedListener(listener)
		try {
			launch(WRITE_ID).use {
				assertTrue(device.wait(Until.hasObject(By.text("Sensitive text is hidden until you choose to reveal it.")), TIMEOUT_MS))
				assertEquals("before review", clipboard.primaryClip?.getItemAt(0)?.text?.toString())
				device.findObject(By.text("Copy")).click()
				assertTrue(changed.await(TIMEOUT_MS, TimeUnit.MILLISECONDS))
				assertTrue(device.wait(Until.gone(By.text("Copy")), TIMEOUT_MS))
			}
		} finally {
			clipboard.removePrimaryClipChangedListener(listener)
		}

		assertEquals(exactText, observedText.get())
		assertEquals(true, observedSensitive.get())
		MirrorDb(context).use { db ->
			val result = db.pendingOutbox().single { it.op == "phone.device.command.result" }
			val payload = Json.parseToJsonElement(result.payload).jsonObject
			assertEquals("executed", payload.getValue("status").jsonPrimitive.content)
			assertFalse("clipboard_text" in payload)
		}
	}

	@Test
	fun invalidLaunchNeverReadsOrChangesTheClipboard() {
		val sensitive = ClipData.newPlainText("test", "unchanged").also {
			it.description.extras = PersistableBundle().apply {
				putBoolean(ClipDescription.EXTRA_IS_SENSITIVE, true)
			}
		}
		clipboard.setPrimaryClip(sensitive)
		val changes = AtomicInteger(0)
		val listener = ClipboardManager.OnPrimaryClipChangedListener { changes.incrementAndGet() }
		clipboard.addPrimaryClipChangedListener(listener)
		try {
			launch("not-a-command").use {
				assertTrue(device.wait(Until.hasObject(By.text("This clipboard request is no longer available.")), TIMEOUT_MS))
				assertEquals("unchanged", clipboard.primaryClip?.getItemAt(0)?.text?.toString())
				assertTrue(clipboard.primaryClipDescription?.extras?.getBoolean(ClipDescription.EXTRA_IS_SENSITIVE, false) == true)
			}
		} finally {
			clipboard.removePrimaryClipChangedListener(listener)
		}
		assertEquals(0, changes.get())
		MirrorDb(context).use { assertTrue(it.pendingOutbox().isEmpty()) }
	}

	private fun launch(commandId: String): ActivityScenario<ClipboardReviewActivity> =
		ActivityScenario.launch(
			Intent(context, ClipboardReviewActivity::class.java)
				.setAction(PhoneDeviceCommands.ACTION_APPROVE)
				.putExtra(PhoneDeviceCommands.EXTRA_COMMAND_ID, commandId),
		)

	private fun seedRead(id: String) {
		val now = System.currentTimeMillis()
		seed(
			id,
			"""{"id":"$id","kind":"clipboard_read","confirmation_policy":"always","created_at":$now,"expires_at":${now + 60_000}}""",
			now,
		)
	}

	private fun seedWrite(
		id: String,
		text: String,
		sensitive: Boolean,
	) {
		val now = System.currentTimeMillis()
		val encoded = Json.encodeToString(text)
		seed(
			id,
			"""{"id":"$id","kind":"clipboard_write","text":$encoded,"sensitive":$sensitive,"confirmation_policy":"always","created_at":$now,"expires_at":${now + 60_000}}""",
			now,
		)
	}

	private fun seed(
		id: String,
		row: String,
		now: Long,
	) {
		MirrorDb(context).use { db ->
			db.replaceRows("deviceCommands", mapOf("deviceCommands:$id" to row))
			db.markPhoneDeviceCommandAwaiting(id, 0, now)
		}
	}

	private companion object {
		const val READ_ID = "00000000-0000-4000-8000-000000000081"
		const val WRITE_ID = "00000000-0000-4000-8000-000000000082"
		const val TIMEOUT_MS = 5_000L
	}
}
