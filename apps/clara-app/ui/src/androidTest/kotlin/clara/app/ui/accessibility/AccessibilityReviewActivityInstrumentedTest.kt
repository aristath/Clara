package clara.app.ui.accessibility

import android.content.Context
import android.content.Intent
import androidx.test.core.app.ActivityScenario
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import androidx.test.uiautomator.By
import androidx.test.uiautomator.UiDevice
import androidx.test.uiautomator.Until
import clara.app.system.accessibility.AccessibilityPolicyStore
import clara.app.system.device.PhoneDeviceCommands
import clara.app.system.security.SensitivePayloadCodec
import clara.app.system.sync.MirrorDb
import org.junit.After
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class AccessibilityReviewActivityInstrumentedTest {
	private lateinit var context: Context
	private lateinit var device: UiDevice

	@Before
	fun reset() {
		context = ApplicationProvider.getApplicationContext()
		device = UiDevice.getInstance(InstrumentationRegistry.getInstrumentation())
		context.deleteDatabase(MirrorDb.NAME)
		SensitivePayloadCodec.clear(context)
		AccessibilityPolicyStore(context).clear()
		seed("Publish the reviewed draft")
	}

	@After
	fun clean() {
		AccessibilityPolicyStore(context).clear()
		context.deleteDatabase(MirrorDb.NAME)
		SensitivePayloadCodec.clear(context)
	}

	@Test
	fun recreationRestoresTheReviewAndRejectsASameIdCommandMutation() {
		val intent =
			Intent(context, AccessibilityReviewActivity::class.java)
				.setAction(PhoneDeviceCommands.ACTION_APPROVE)
				.putExtra(PhoneDeviceCommands.EXTRA_COMMAND_ID, COMMAND_ID)
		ActivityScenario.launch<AccessibilityReviewActivity>(intent).use { scenario ->
			assertTrue(device.wait(Until.hasObject(By.text("Publish the reviewed draft")), TIMEOUT_MS))
			scenario.recreate()
			assertTrue(device.wait(Until.hasObject(By.text("Publish the reviewed draft")), TIMEOUT_MS))
			MirrorDb(context).use { db -> assertNotNull(db.phoneAccessibilityReviewAuthority(COMMAND_ID)) }

			seed("Perform a changed unreviewed action", markAwaiting = false)
			scenario.recreate()
			assertTrue(
				device.wait(
					Until.hasObject(By.textContains("changed after it was first reviewed")),
					TIMEOUT_MS,
				),
			)
		}
	}

	private fun seed(
		request: String,
		markAwaiting: Boolean = true,
	) {
		val now = System.currentTimeMillis()
		val command =
			"""{"id":"$COMMAND_ID","kind":"accessibility_workflow","user_request":"$request","allowed_packages":["com.example.editor"],"steps":[{"id":"publish","action":"click","package_name":"com.example.editor","selector":{"text":"Publish"}}],"risk":"ordinary","confirmation_policy":"always","created_at":$now,"expires_at":${now + 60_000}}"""
		MirrorDb(context).use { db ->
			db.upsertRows("deviceCommands", mapOf("deviceCommands:$COMMAND_ID" to command))
			if (markAwaiting) db.markPhoneDeviceCommandAwaiting(COMMAND_ID, 0, now)
		}
	}

	private companion object {
		const val COMMAND_ID = "00000000-0000-4000-8000-000000000061"
		const val TIMEOUT_MS = 5_000L
	}
}
