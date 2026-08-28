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
import java.security.KeyStore

@RunWith(AndroidJUnit4::class)
class SensitiveDraftStoreInstrumentedTest {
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
	fun encryptsDraftsAndReopensThemWithTheKeystoreKey() {
		val secret = "Bearer private-memory-key"
		SensitiveDraftStore(context).save("settings:memory", secret)

		val files = File(context.filesDir, SensitiveDraftStore.DIRECTORY).listFiles().orEmpty()
		assertEquals(1, files.size)
		assertFalse(String(files.single().readBytes(), StandardCharsets.UTF_8).contains(secret))
		assertEquals(secret, SensitiveDraftStore(context).load("settings:memory"))
	}

	@Test
	fun authenticatesTheLogicalKeyAndErasesEverything() {
		val store = SensitiveDraftStore(context)
		store.save("settings:memory", "memory-secret")
		store.save("settings:mcp", "mcp-secret")
		val files = File(context.filesDir, SensitiveDraftStore.DIRECTORY).listFiles()!!.sortedBy(File::getName)
		val first = files[0].readBytes()
		val second = files[1].readBytes()
		files[0].writeBytes(second)
		files[1].writeBytes(first)

		assertNull(store.load("settings:memory"))
		assertNull(store.load("settings:mcp"))
		assertTrue(store.loadResult("settings:memory").isFailure)
		assertTrue(store.loadResult("settings:mcp").isFailure)
		store.clear()
		assertFalse(File(context.filesDir, SensitiveDraftStore.DIRECTORY).exists())
		assertFalse(KeyStore.getInstance("AndroidKeyStore").apply { load(null) }.containsAlias(SensitiveDraftStore.KEY_ALIAS))
		assertTrue(files.all { !it.exists() })
	}
}
