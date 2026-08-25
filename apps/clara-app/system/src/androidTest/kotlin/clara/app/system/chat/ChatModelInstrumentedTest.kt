package clara.app.system.chat

import android.content.Context
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import clara.app.system.service.DataSyncService
import clara.app.system.sync.MirrorDb
import org.junit.After
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class ChatModelInstrumentedTest {
	private lateinit var context: Context

	@Before
	fun reset() {
		context = ApplicationProvider.getApplicationContext()
		context.deleteDatabase(MirrorDb.NAME)
		context.getSharedPreferences("chat", Context.MODE_PRIVATE).edit().clear().commit()
	}

	@After
	fun clean() {
		context.deleteDatabase(MirrorDb.NAME)
		context.getSharedPreferences("chat", Context.MODE_PRIVATE).edit().clear().commit()
	}

	@Test
	fun invalidatedBoxSessionClearsTheLiveAndPersistedSelection() {
		ChatModel(context).use { model ->
			model.setActiveSession("deleted-session")
			val detach = model.attach()
			try {
				assertTrue(context.getSharedPreferences("chat", Context.MODE_PRIVATE).contains("active_session"))
				DataSyncService.notifyChatSessionInvalidated()
				assertNull(model.activeSessionId)
				assertFalse(context.getSharedPreferences("chat", Context.MODE_PRIVATE).contains("active_session"))
			} finally {
				detach()
			}
		}
	}
}
