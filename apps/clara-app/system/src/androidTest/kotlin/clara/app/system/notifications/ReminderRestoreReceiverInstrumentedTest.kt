package clara.app.system.notifications

import android.content.Context
import android.content.Intent
import android.os.SystemClock
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import clara.app.system.sync.MirrorDb
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class ReminderRestoreReceiverInstrumentedTest {
	private val context = ApplicationProvider.getApplicationContext<Context>()

	@Before
	@After
	fun clearReminderState() {
		MirrorDb(context).use { db ->
			db.scheduledReminders().keys.forEach(db::removeScheduledReminder)
			db.snoozedReminders().keys.forEach(db::removeSnoozedReminder)
		}
	}

	@Test
	fun wallClockChangesForceReconciliationWhileUnrelatedBroadcastsAreIgnored() {
		MirrorDb(context).use { it.setScheduledReminder("orphan", Long.MAX_VALUE) }
		ReminderRestoreReceiver().onReceive(context, Intent(Intent.ACTION_SCREEN_ON))
		MirrorDb(context).use { assertEquals(Long.MAX_VALUE, it.scheduledReminders()["orphan"]) }

		ReminderRestoreReceiver().onReceive(context, Intent(Intent.ACTION_TIME_CHANGED))
		val deadline = SystemClock.elapsedRealtime() + 5_000
		while (SystemClock.elapsedRealtime() < deadline) {
			if (MirrorDb(context).use { "orphan" !in it.scheduledReminders() }) break
			SystemClock.sleep(25)
		}
		assertTrue(MirrorDb(context).use { "orphan" !in it.scheduledReminders() })
	}
}
