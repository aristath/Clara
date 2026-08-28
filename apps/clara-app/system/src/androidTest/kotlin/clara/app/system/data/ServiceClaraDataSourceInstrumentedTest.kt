package clara.app.system.data

import android.content.Context
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import clara.app.system.security.SensitiveDraftStore
import clara.app.system.security.SensitivePayloadCodec
import clara.app.system.sync.MirrorDb
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import java.io.File

@RunWith(AndroidJUnit4::class)
class ServiceClaraDataSourceInstrumentedTest {
	private lateinit var context: Context

	@Before
	fun reset() {
		context = ApplicationProvider.getApplicationContext()
		context.deleteDatabase(MirrorDb.NAME)
		SensitiveDraftStore.clear(context)
		SensitivePayloadCodec.clear(context)
	}

	@After
	fun clean() {
		context.deleteDatabase(MirrorDb.NAME)
		SensitiveDraftStore.clear(context)
		SensitivePayloadCodec.clear(context)
	}

	@Test
	fun legacyEncryptedFileMigratesIntoTransactionalEncryptedDraftStorage() {
		SensitiveDraftStore(context).save("settings:mcp-server", "Bearer legacy-secret")
		ServiceClaraDataSource(context).use { source ->
			assertEquals("Bearer legacy-secret", source.loadSensitiveDraft("settings:mcp-server"))
		}

		assertFalse(File(context.filesDir, SensitiveDraftStore.DIRECTORY).exists())
		MirrorDb(context).use { db ->
			assertEquals("Bearer legacy-secret", db.loadSensitiveDraft("settings:mcp-server"))
			val payload =
				db.readableDatabase.rawQuery("SELECT payload FROM drafts", null).use {
					it.moveToFirst()
					it.getString(0)
				}
			assertEquals(true, SensitivePayloadCodec.isEncoded(payload))
			assertFalse(payload.contains("legacy-secret"))
		}
	}
}
