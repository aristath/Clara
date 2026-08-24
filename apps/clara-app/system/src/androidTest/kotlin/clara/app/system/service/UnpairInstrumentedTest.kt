package clara.app.system.service

import android.content.Context
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import clara.app.system.identity.DeviceIdentity
import clara.app.system.sync.MirrorDb
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import java.io.File
import java.util.Base64

@RunWith(AndroidJUnit4::class)
class UnpairInstrumentedTest {
	@Test
	fun unpairErasesPairingIdentityAndAllOfflineData() {
		val context = ApplicationProvider.getApplicationContext<Context>()
		val boxKey = Base64.getEncoder().encodeToString(ByteArray(32))
		DataSyncService.savePairing(context, boxKey, "user-1", "box", 4100)
		DeviceIdentity(context).publicKeyRaw
		MirrorDb(context).use { db ->
			db.upsertRows("todos", mapOf("todos:1" to "{\"id\":1}"))
			db.saveDraft("chat:new", "private draft")
			db.enqueueOutbox("todo.create", buildJsonObject { put("title", "private") }, "unpair-test")
		}
		val cachedDownload = File(context.cacheDir, "clara-downloads/test/content.bin")
		cachedDownload.parentFile!!.mkdirs()
		cachedDownload.writeText("private attachment")
		val stagedUpload = File(context.cacheDir, "clara-uploads/test/content")
		stagedUpload.parentFile!!.mkdirs()
		stagedUpload.writeText("private upload")
		assertTrue(DataSyncService.hasPairing(context))
		assertTrue(context.getDatabasePath(MirrorDb.NAME).exists())

		DataSyncService.unpair(context)

		assertFalse(DataSyncService.hasPairing(context))
		assertFalse(context.getDatabasePath(MirrorDb.NAME).exists())
		assertFalse(File(context.filesDir, "device_identity.bin").exists())
		assertFalse(File(context.filesDir, "device_pubkey.bin").exists())
		assertFalse(File(context.cacheDir, "clara-downloads").exists())
		assertFalse(File(context.cacheDir, "clara-uploads").exists())
	}
}
