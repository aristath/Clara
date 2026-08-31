package clara.app.system.service

import android.content.Context
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import clara.app.system.identity.DeviceIdentity
import clara.app.system.notifications.NotificationCaptureMode
import clara.app.system.notifications.PhoneNotificationSettings
import clara.app.system.pipe.BoxEndpoint
import clara.app.system.security.SensitiveDraftStore
import clara.app.system.sync.MirrorDb
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import org.junit.Assert.assertFalse
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.After
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import java.io.File
import java.util.Base64

@RunWith(AndroidJUnit4::class)
class UnpairInstrumentedTest {
	private lateinit var context: Context

	@Before
	fun reset() {
		context = ApplicationProvider.getApplicationContext()
		DataSyncService.unpair(context)
	}

	@After
	fun clean() {
		DataSyncService.unpair(context)
	}

	@Test
	fun unpairErasesPairingIdentityAndAllOfflineData() {
		val boxKey = Base64.getEncoder().encodeToString(ByteArray(32))
		DataSyncService.savePairing(context, boxKey, "user-1", testEndpoint())
		DeviceIdentity(context).publicKeyRaw
		SensitiveDraftStore(context).save("settings:memory", "private key")
		PhoneNotificationSettings(context).apply {
			setEnabled(true)
			setIncludeSensitive(true)
			setAppMode("org.example.chat", NotificationCaptureMode.INCLUDE)
		}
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
		assertFalse(File(context.filesDir, SensitiveDraftStore.DIRECTORY).exists())
		assertFalse(File(context.cacheDir, "clara-downloads").exists())
		assertFalse(File(context.cacheDir, "clara-uploads").exists())
		assertFalse(PhoneNotificationSettings(context).preferences().enabled)
		assertFalse(PhoneNotificationSettings(context).preferences().includeSensitive)
		assertEquals(NotificationCaptureMode.DEFAULT, PhoneNotificationSettings(context).appMode("org.example.chat"))
	}

	@Test
	fun interruptedUnpairBlocksReconnectAndPairingUntilCleanupResumes() {
		val boxKey = Base64.getEncoder().encodeToString(ByteArray(32) { 3 })
		assertTrue(DataSyncService.savePairing(context, boxKey, "user-1", testEndpoint()))
		MirrorDb(context).use { db -> db.saveDraft("chat:new", "erase after restart") }

		assertTrue(DataSyncService.beginUnpair(context))
		assertTrue(DataSyncService.hasPendingUnpair(context))
		assertFalse(DataSyncService.hasPairing(context))
		assertFalse(DataSyncService.savePairing(context, boxKey, "user-1", testEndpoint(user = "user-2")))

		assertTrue(DataSyncService.finishPendingUnpair(context))
		assertFalse(DataSyncService.hasPendingUnpair(context))
		assertFalse(DataSyncService.hasPairing(context))
		assertFalse(context.getDatabasePath(MirrorDb.NAME).exists())
	}

	@Test
	fun rePairingTheSameBoxPreservesIdentityMirrorDraftsAndOutbox() {
		val boxKey = Base64.getEncoder().encodeToString(ByteArray(32) { 7 })
		DataSyncService.savePairing(context, boxKey, "user-1", testEndpoint())
		val identity = DeviceIdentity(context).publicKeyRaw
		MirrorDb(context).use { db ->
			db.upsertRows("todos", mapOf("todos:1" to "{\"id\":1}"))
			db.saveDraft("chat:new", "unfinished")
			db.enqueueOutbox("todo.create", buildJsonObject { put("title", "queued") }, "repair-test")
		}

		assertTrue(DataSyncService.isPairedBox(context, boxKey))
		assertFalse(DataSyncService.isPairedBox(context, Base64.getEncoder().encodeToString(ByteArray(32) { 8 })))
		DataSyncService.savePairing(context, boxKey, "", testEndpoint(user = "user-2"), pairingToken = "one-time")

		assertArrayEquals(identity, DeviceIdentity(context).publicKeyRaw)
		MirrorDb(context).use { db ->
			assertEquals("{\"id\":1}", db.rows("todos")["todos:1"])
			assertEquals("unfinished", db.loadDraft("chat:new"))
			assertEquals("repair-test", db.pendingOutbox(now = Long.MAX_VALUE).single().idemKey)
		}
	}

	private fun testEndpoint(user: String = "user-1"): BoxEndpoint =
		BoxEndpoint("wss://clara.example.invalid/api/pipe/ws", user, "token_12345678901234567890")
}
