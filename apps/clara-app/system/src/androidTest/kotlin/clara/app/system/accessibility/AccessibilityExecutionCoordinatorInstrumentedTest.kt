package clara.app.system.accessibility

import android.content.Context
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import clara.app.system.security.SensitivePayloadCodec
import clara.app.system.sync.MirrorDb
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class AccessibilityExecutionCoordinatorInstrumentedTest {
	private lateinit var context: Context

	@Before
	fun reset() {
		context = ApplicationProvider.getApplicationContext()
		context.deleteDatabase(MirrorDb.NAME)
		SensitivePayloadCodec.clear(context)
	}

	@After
	fun clean() {
		AccessibilityPolicyStore(context).clear()
		context.deleteDatabase(MirrorDb.NAME)
		SensitivePayloadCodec.clear(context)
	}

	@Test
	fun reviewedDeclineIsAuditedReportedAndReplaySafe() {
		val now = System.currentTimeMillis()
		val command =
			"""{"id":"$COMMAND_ID","kind":"accessibility_workflow","user_request":"Publish the reviewed draft","allowed_packages":["com.example.editor"],"steps":[{"id":"publish","action":"click","package_name":"com.example.editor","selector":{"text":"Publish"}}],"risk":"ordinary","confirmation_policy":"always","created_at":$now,"expires_at":${now + 60_000}}"""
		MirrorDb(context).use { db ->
			db.upsertRows("deviceCommands", mapOf("deviceCommands:$COMMAND_ID" to command))
			assertTrue(db.markPhoneDeviceCommandAwaiting(COMMAND_ID, 0, now))
		}

		assertTrue(AccessibilityExecutionCoordinator.recordReviewed(context, COMMAND_ID))
		assertTrue(AccessibilityExecutionCoordinator.denyReviewed(context, COMMAND_ID, now + 1))
		assertFalse(AccessibilityExecutionCoordinator.denyReviewed(context, COMMAND_ID, now + 2))

		MirrorDb(context).use { db ->
			assertEquals("reported", db.phoneDeviceCommandDeliveries()[COMMAND_ID]?.status)
			assertEquals(listOf("reviewed", "blocked"), db.phoneAccessibilityAudit(COMMAND_ID).map { it.eventType })
			assertEquals(
				listOf("phone.accessibility.audit", "phone.accessibility.audit", "phone.device.command.result"),
				db.pendingOutbox(now = Long.MAX_VALUE).map { it.op },
			)
		}
	}

	private companion object {
		const val COMMAND_ID = "00000000-0000-4000-8000-000000000025"
	}
}
