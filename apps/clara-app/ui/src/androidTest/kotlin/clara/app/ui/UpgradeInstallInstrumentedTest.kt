package clara.app.ui

import android.content.Context
import android.content.Intent
import android.provider.DocumentsContract
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import clara.app.system.identity.DeviceIdentity
import clara.app.system.files.LocalUploadStore
import clara.app.system.files.PhoneFolderAccess
import clara.app.system.files.PhoneFolderState
import clara.app.system.files.RemoteFileSource
import clara.app.system.files.UploadPurpose
import clara.app.system.pipe.BoxEndpoint
import clara.app.system.security.SensitiveDraftStore
import clara.app.system.service.DataSyncService
import clara.app.system.sync.MirrorDb
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import java.io.File
import java.util.Base64

/**
 * State probe driven on both sides of a literal `adb install -r` by
 * scripts/test-upgrade-install.sh. A normal connected test run exercises the
 * same state round trip without claiming that an APK replacement occurred.
 */
@RunWith(AndroidJUnit4::class)
class UpgradeInstallInstrumentedTest {
	private val context: Context
		get() = ApplicationProvider.getApplicationContext()

	@Test
	fun pairingAndOfflineStateSurviveApkUpgrade() {
		when (InstrumentationRegistry.getArguments().getString(ARG_PHASE)) {
			PHASE_SEED -> seed(currentVersionCode())
			PHASE_VERIFY -> verify(requireUpgrade = true)
			null -> {
				try {
					seed(currentVersionCode())
					verify(requireUpgrade = false)
				} finally {
					DataSyncService.unpair(context)
					markers().edit().clear().commit()
				}
			}
			else -> error("Unknown $ARG_PHASE instrumentation argument")
		}
	}

	private fun seed(versionCode: Long) {
		DataSyncService.unpair(context)
		markers().edit().clear().commit()
		val phonePublicKey = DeviceIdentity(context).publicKeyBase64
		DataSyncService.savePairing(
			context = context,
			boxPubkeyB64 = BOX_PUBLIC_KEY,
			user = "upgrade-user",
			endpoint = BoxEndpoint("wss://clara.example.invalid/api/pipe/ws", "user-1", "token_12345678901234567890"),
		)
		MirrorDb(context).use { db ->
			db.upsertRows("todos", mapOf("todos:upgrade" to TODO_PAYLOAD))
			db.setSyncState("todos", "log", 41, 7, "upgrade-version")
			db.saveDraft("chat:upgrade", DRAFT_PAYLOAD)
			db.cacheRpc("diagnostics.get", buildJsonObject {}, buildJsonObject { put("status", "seeded") })
			assertTrue(db.enqueueOutbox("todo.create", buildJsonObject { put("title", "queued across upgrade") }, OUTBOX_KEY))
		}
		SensitiveDraftStore(context).save(SENSITIVE_KEY, SENSITIVE_PAYLOAD)
		seedPhoneFolderGrant()
		val download = File(context.cacheDir, DOWNLOAD_PATH)
		assertTrue(download.parentFile!!.mkdirs() || download.parentFile!!.isDirectory)
		download.writeText(DOWNLOAD_PAYLOAD)
		seedPendingUpload()
		assertTrue(
			markers()
				.edit()
				.putLong(KEY_BASELINE_VERSION, versionCode)
				.putString(KEY_PHONE_PUBLIC_KEY, phonePublicKey)
				.commit(),
		)
		verify(requireUpgrade = false)
	}

	private fun verify(requireUpgrade: Boolean) {
		val baselineVersion = markers().getLong(KEY_BASELINE_VERSION, -1)
		assertTrue("The baseline APK did not seed its version", baselineVersion > 0)
		if (requireUpgrade) {
			assertTrue("The replacement APK must have a higher versionCode", currentVersionCode() > baselineVersion)
		}
		assertTrue("Pairing route was lost", DataSyncService.hasPairing(context))
		assertTrue("Pinned box identity was lost", DataSyncService.isPairedBox(context, BOX_PUBLIC_KEY))
		assertEquals(markers().getString(KEY_PHONE_PUBLIC_KEY, null), DeviceIdentity(context).publicKeyBase64)
		MirrorDb(context).use { db ->
			assertEquals(TODO_PAYLOAD, db.rows("todos")["todos:upgrade"])
			assertEquals(MirrorDb.SyncState("log", 41, 7, "upgrade-version"), db.getSyncState("todos"))
			assertEquals(DRAFT_PAYLOAD, db.loadDraft("chat:upgrade"))
			assertEquals("{\"status\":\"seeded\"}", db.cachedRpc("diagnostics.get", buildJsonObject {}))
			assertEquals(OUTBOX_KEY, db.pendingOutbox(now = Long.MAX_VALUE).single().idemKey)
		}
		assertEquals(SENSITIVE_PAYLOAD, SensitiveDraftStore(context).load(SENSITIVE_KEY))
		val phoneFolder = runBlocking { PhoneFolderAccess(context).folders().single() }
		assertEquals("Upgrade folder", phoneFolder.displayName)
		assertEquals(PhoneFolderState.AVAILABLE, phoneFolder.state)
		assertTrue(phoneFolder.writable)
		val download = File(context.cacheDir, DOWNLOAD_PATH)
		assertTrue(download.isFile)
		assertEquals(DOWNLOAD_PAYLOAD, download.readText())
		val upload = runBlocking { LocalUploadStore(context).pending().single() }
		assertEquals(UPLOAD_ID, upload.uploadId)
		assertEquals(RemoteFileSource.WORKSPACE, upload.source)
		assertEquals(UploadPurpose.WORKSPACE, upload.purpose)
		assertEquals(UPLOAD_REMOTE_PATH, upload.path)
		assertEquals(UPLOAD_FILENAME, upload.filename)
		assertEquals(UPLOAD_MIME_TYPE, upload.mimeType)
		assertTrue(upload.overwrite)
		assertEquals(UPLOAD_PAYLOAD, upload.file.readText())
	}

	private fun seedPendingUpload() {
		val directory = File(context.noBackupFilesDir, "${LocalUploadStore.DIRECTORY}/$UPLOAD_ID")
		assertTrue(directory.mkdirs() || directory.isDirectory)
		File(directory, "content").writeText(UPLOAD_PAYLOAD)
		File(directory, "upload.json").writeText(
			buildJsonObject {
				put("uploadId", UPLOAD_ID)
				put("source", RemoteFileSource.WORKSPACE.name)
				put("purpose", UploadPurpose.WORKSPACE.name)
				put("path", UPLOAD_REMOTE_PATH)
				put("filename", UPLOAD_FILENAME)
				put("mimeType", UPLOAD_MIME_TYPE)
				put("overwrite", true)
			}.toString(),
		)
	}

	private fun seedPhoneFolderGrant() {
		val instrumentationContext = InstrumentationRegistry.getInstrumentation().context
		val tree = DocumentsContract.buildTreeDocumentUri("${instrumentationContext.packageName}.phone-folder-upgrade", UpgradeDocumentsProvider.ROOT_ID)
		val flags =
			Intent.FLAG_GRANT_READ_URI_PERMISSION or
				Intent.FLAG_GRANT_WRITE_URI_PERMISSION or
				Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION or
				Intent.FLAG_GRANT_PREFIX_URI_PERMISSION
		instrumentationContext.grantUriPermission(context.packageName, tree, flags)
		runBlocking {
			PhoneFolderAccess(context).link(
				tree,
				Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_GRANT_WRITE_URI_PERMISSION,
			)
		}
	}

	private fun currentVersionCode(): Long =
		context.packageManager.getPackageInfo(context.packageName, 0).longVersionCode

	private fun markers() = context.getSharedPreferences(MARKER_PREFS, Context.MODE_PRIVATE)

	private companion object {
		const val ARG_PHASE = "upgradePhase"
		const val PHASE_SEED = "seed"
		const val PHASE_VERIFY = "verify"
		const val MARKER_PREFS = "upgrade-install-acceptance"
		const val KEY_BASELINE_VERSION = "baseline-version"
		const val KEY_PHONE_PUBLIC_KEY = "phone-public-key"
		const val SENSITIVE_KEY = "upgrade:sensitive"
		const val SENSITIVE_PAYLOAD = "Bearer upgrade-secret"
		const val DRAFT_PAYLOAD = "unfinished upgrade draft"
		const val TODO_PAYLOAD = "{\"id\":\"upgrade\",\"title\":\"Preserved\"}"
		const val OUTBOX_KEY = "upgrade-outbox"
		const val DOWNLOAD_PATH = "clara-downloads/upgrade/verified.txt"
		const val DOWNLOAD_PAYLOAD = "hash-verified download retained across APK replacement"
		const val UPLOAD_ID = "01234567-89ab-4def-8abc-0123456789ab"
		const val UPLOAD_REMOTE_PATH = "notes/upgrade.txt"
		const val UPLOAD_FILENAME = "upgrade.txt"
		const val UPLOAD_MIME_TYPE = "text/plain"
		const val UPLOAD_PAYLOAD = "staged upload retained across APK replacement"
		val BOX_PUBLIC_KEY: String = Base64.getEncoder().encodeToString(ByteArray(32) { 23 })
	}
}
