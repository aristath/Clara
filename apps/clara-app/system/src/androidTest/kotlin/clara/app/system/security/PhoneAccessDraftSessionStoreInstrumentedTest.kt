package clara.app.system.security

import android.content.Context
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import java.io.File
import java.nio.charset.StandardCharsets

@RunWith(AndroidJUnit4::class)
class PhoneAccessDraftSessionStoreInstrumentedTest {
	private lateinit var context: Context

	@Before
	fun reset() {
		context = ApplicationProvider.getApplicationContext()
		SensitiveDraftStore.clear(context)
	}

	@After
	fun clean() {
		SensitiveDraftStore.clear(context)
	}

	@Test
	fun atomicallySwitchesAndOwnerSafelyClearsTheEncryptedActiveEditor() {
		val store = PhoneAccessDraftSessionStore(context)
		assertTrue(store.activate(PhoneAccessDraftEditor.CONTACTS))
		assertTrue(store.activate(PhoneAccessDraftEditor.CALENDARS))
		assertEquals(PhoneAccessDraftEditor.CALENDARS, PhoneAccessDraftSessionStore(context).active().getOrThrow())
		assertTrue(store.deactivate(PhoneAccessDraftEditor.CONTACTS))
		assertEquals(PhoneAccessDraftEditor.CALENDARS, store.active().getOrThrow())

		val encodedFiles = File(context.filesDir, SensitiveDraftStore.DIRECTORY).listFiles().orEmpty()
		assertEquals(1, encodedFiles.size)
		assertFalse(String(encodedFiles.single().readBytes(), StandardCharsets.UTF_8).contains("calendars"))
		assertTrue(store.deactivate(PhoneAccessDraftEditor.CALENDARS))
		assertNull(store.active().getOrThrow())
	}
}
