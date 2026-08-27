package clara.app.ui.documents

import android.content.Context
import android.content.Intent
import androidx.test.core.app.ActivityScenario
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import clara.app.system.device.PhoneDeviceCommands
import clara.app.system.files.DownloadedFile
import clara.app.system.files.PhoneDocumentCoordinator
import clara.app.system.files.PhoneDocumentDownloadResult
import clara.app.system.files.PhoneDocumentOpenResult
import clara.app.system.files.RemoteFileSource
import clara.app.system.sync.MirrorDb
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import java.io.File
import java.util.concurrent.atomic.AtomicBoolean

@RunWith(AndroidJUnit4::class)
class DocumentOpenActivityInstrumentedTest {
	private lateinit var context: Context

	@Before
	fun prepare() {
		context = ApplicationProvider.getApplicationContext()
		context.deleteDatabase(MirrorDb.NAME)
	}

	@After
	fun clean() {
		context.deleteDatabase(MirrorDb.NAME)
	}

	@Test
	fun verifiedDownloadDoesNothingUntilTheSeparateOpenConfirmation() {
		seedWorkspace(WORKSPACE_ID)
		launch(WORKSPACE_ID).use { scenario ->
			scenario.onActivity { activity ->
				val envelope = checkNotNull(PhoneDocumentCoordinator.command(activity, WORKSPACE_ID))
				val file = File(activity.cacheDir, "document-test.txt").apply { writeText("verified") }
				val result =
					runBlocking {
						PhoneDocumentCoordinator.downloadReviewed(activity, WORKSPACE_ID, envelope.fingerprint) { remote, expected ->
							assertEquals(RemoteFileSource.WORKSPACE, remote.source)
							assertEquals("reports/final.txt", remote.key)
							assertEquals(null, expected)
							DownloadedFile(file, "final.txt", "text/plain", file.length(), "ab".repeat(32))
						}
					}
				val ready = result as PhoneDocumentDownloadResult.Ready
				MirrorDb(activity).use { db ->
					assertEquals("awaiting", db.phoneDeviceCommandDeliveries().getValue(WORKSPACE_ID).status)
					assertTrue(db.pendingOutbox().isEmpty())
				}

				val opened = AtomicBoolean(false)
				assertEquals(
					PhoneDocumentOpenResult.Executed,
					PhoneDocumentCoordinator.openReviewed(activity, WORKSPACE_ID, envelope.fingerprint, ready.document) {
						assertEquals(file, it.file)
						opened.set(true)
					},
				)
				assertTrue(opened.get())
			}
		}

		MirrorDb(context).use { db ->
			val result = db.pendingOutbox().single { it.op == "phone.device.command.result" }
			val payload = Json.parseToJsonElement(result.payload).jsonObject
			assertEquals("executed", payload.getValue("status").jsonPrimitive.content)
			assertEquals("reported", db.phoneDeviceCommandDeliveries().getValue(WORKSPACE_ID).status)
		}
	}

	@Test
	fun immutableAssetMustStillMatchTheCoreChecksumAtOpenTime() {
		seedAsset(ASSET_ID)
		launch(ASSET_ID).use { scenario ->
			scenario.onActivity { activity ->
				val envelope = checkNotNull(PhoneDocumentCoordinator.command(activity, ASSET_ID))
				val file = File(activity.cacheDir, "asset-test.bin").apply { writeBytes(byteArrayOf(1, 2, 3)) }
				val downloaded =
					runBlocking {
						PhoneDocumentCoordinator.downloadReviewed(activity, ASSET_ID, envelope.fingerprint) { remote, expected ->
							assertEquals(RemoteFileSource.ASSET, remote.source)
							assertEquals(EXPECTED_SHA, expected)
							DownloadedFile(file, "asset.bin", "application/octet-stream", file.length(), "cd".repeat(32))
						}
					} as PhoneDocumentDownloadResult.Ready
				val opened = AtomicBoolean(false)
				val result =
					PhoneDocumentCoordinator.openReviewed(activity, ASSET_ID, envelope.fingerprint, downloaded.document) {
						opened.set(true)
					}
				assertTrue(result is PhoneDocumentOpenResult.Blocked)
				assertTrue(!opened.get())
				MirrorDb(activity).use { db ->
					assertEquals("awaiting", db.phoneDeviceCommandDeliveries().getValue(ASSET_ID).status)
					assertTrue(db.pendingOutbox().isEmpty())
				}
			}
		}
	}

	@Test
	fun viewerFailureIsReportedAndNeverRetriedAsAnOpen() {
		seedWorkspace(WORKSPACE_ID)
		launch(WORKSPACE_ID).use { scenario ->
			scenario.onActivity { activity ->
				val envelope = checkNotNull(PhoneDocumentCoordinator.command(activity, WORKSPACE_ID))
				val file = File(activity.cacheDir, "viewer-failure.txt").apply { writeText("verified") }
				val downloaded =
					runBlocking {
						PhoneDocumentCoordinator.downloadReviewed(activity, WORKSPACE_ID, envelope.fingerprint) { _, _ ->
							DownloadedFile(file, "viewer-failure.txt", "text/plain", file.length(), "ab".repeat(32))
						}
					} as PhoneDocumentDownloadResult.Ready
				val result =
					PhoneDocumentCoordinator.openReviewed(activity, WORKSPACE_ID, envelope.fingerprint, downloaded.document) {
						error("No installed Android app can open this document type.")
					}
				assertTrue(result is PhoneDocumentOpenResult.Blocked)
				val second = PhoneDocumentCoordinator.openReviewed(activity, WORKSPACE_ID, envelope.fingerprint, downloaded.document) {}
				assertTrue(second is PhoneDocumentOpenResult.Blocked)
			}
		}

		MirrorDb(context).use { db ->
			val payload = Json.parseToJsonElement(db.pendingOutbox().single().payload).jsonObject
			assertEquals("failed", payload.getValue("status").jsonPrimitive.content)
		}
	}

	private fun launch(commandId: String): ActivityScenario<DocumentOpenActivity> =
		ActivityScenario.launch(
			Intent(context, DocumentOpenActivity::class.java)
				.setAction(PhoneDeviceCommands.ACTION_APPROVE)
				.putExtra(PhoneDeviceCommands.EXTRA_COMMAND_ID, commandId),
		)

	private fun seedWorkspace(id: String) {
		val now = System.currentTimeMillis()
		seed(
			id,
			"""{"id":"$id","kind":"document_open","source":"workspace","path":"reports/final.txt","confirmation_policy":"always","created_at":$now,"expires_at":${now + 60_000}}""",
			now,
		)
	}

	private fun seedAsset(id: String) {
		val now = System.currentTimeMillis()
		seed(
			id,
			"""{"id":"$id","kind":"document_open","source":"asset","asset_id":"asset-1","expected_sha256":"$EXPECTED_SHA","confirmation_policy":"always","created_at":$now,"expires_at":${now + 60_000}}""",
			now,
		)
	}

	private fun seed(
		id: String,
		row: String,
		now: Long,
	) {
		MirrorDb(context).use { db ->
			db.replaceRows("deviceCommands", mapOf("deviceCommands:$id" to row))
			db.markPhoneDeviceCommandAwaiting(id, 0, now)
		}
	}

	private companion object {
		const val WORKSPACE_ID = "00000000-0000-4000-8000-000000000091"
		const val ASSET_ID = "00000000-0000-4000-8000-000000000092"
		val EXPECTED_SHA = "ab".repeat(32)
	}
}
