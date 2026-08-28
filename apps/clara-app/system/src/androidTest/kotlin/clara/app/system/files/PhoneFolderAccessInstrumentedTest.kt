package clara.app.system.files

import android.content.Context
import android.content.Intent
import android.net.Uri
import android.provider.DocumentsContract
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import clara.app.system.security.SensitiveDraftStore
import clara.app.system.service.DataSyncService
import kotlinx.coroutines.runBlocking
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import java.io.File

@RunWith(AndroidJUnit4::class)
class PhoneFolderAccessInstrumentedTest {
	private lateinit var context: Context
	private lateinit var authority: String
	private lateinit var tree: Uri
	private lateinit var root: File

	@Before
	fun setUp() {
		context = ApplicationProvider.getApplicationContext()
		authority = "${context.packageName}.phone-folder-test"
		tree = DocumentsContract.buildTreeDocumentUri(authority, TestDocumentsProvider.ROOT_ID)
		root = File(context.cacheDir, "phone-folder-provider")
		root.deleteRecursively()
		root.mkdirs()
		PhoneFolderAccess.clear(context)
		SensitiveDraftStore.clear(context)
	}

	@After
	fun tearDown() {
		PhoneFolderAccess.clear(context)
		SensitiveDraftStore.clear(context)
		root.deleteRecursively()
	}

	@Test
	fun persistedTreeSupportsBoundedBrowseEditCreateRenameDeleteAndRevocation() = runBlocking {
		File(root, "notes.txt").writeText("before")
		File(root, "Archive").mkdir()
		grant(tree, write = true)
		val access = PhoneFolderAccess(context)

		val linked = access.link(tree, grantFlags(write = true))
		assertEquals("Selected files", linked.displayName)
		assertTrue(linked.writable)
		assertEquals(1, context.contentResolver.persistedUriPermissions.size)

		var listing = access.list(linked.id)
		assertEquals(listOf("Archive", "notes.txt"), listing.entries.map { it.displayName })
		val note = listing.entries.single { it.displayName == "notes.txt" }
		assertTrue(note.textLike)
		assertTrue(note.canWrite)
		assertEquals("before", access.readText(linked.id, note.uri))
		access.writeText(linked.id, note.uri, "before", "after")
		assertEquals("after", File(root, "notes.txt").readText())

		val created = access.createTextFile(linked.id, listing.directory.uri, "new.md", "draft")
		assertEquals("draft", access.readText(linked.id, created.uri))
		val renamed = access.rename(linked.id, created.uri, "renamed.md")
		assertEquals("renamed.md", renamed.displayName)
		val folder = access.createDirectory(linked.id, listing.directory.uri, "Projects")
		assertTrue(folder.directory)
		access.delete(linked.id, renamed.uri)
		assertFalse(File(root, "renamed.md").exists())

		listing = access.list(linked.id)
		assertTrue(listing.entries.any { it.displayName == "Projects" })
		access.unlink(linked.id)
		assertTrue(access.folders().isEmpty())
		assertTrue(context.contentResolver.persistedUriPermissions.isEmpty())
	}

	@Test
	fun lostPermissionAndOutsideDocumentAreRejectedWithoutForgettingTheGrantRecord() = runBlocking {
		File(root, "notes.txt").writeText("private")
		grant(tree, write = true)
		val access = PhoneFolderAccess(context)
		val linked = access.link(tree, grantFlags(write = true))
		val outside = DocumentsContract.buildDocumentUriUsingTree(
			DocumentsContract.buildTreeDocumentUri(authority, "other"),
			"other/secret.txt",
		)
		try {
			access.inspect(linked.id, outside.toString())
			fail("outside tree accepted")
		} catch (error: PhoneFolderException) {
			assertEquals("document_outside_linked_folder", error.reason)
		}

		context.contentResolver.releasePersistableUriPermission(
			tree,
			Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_GRANT_WRITE_URI_PERMISSION,
		)
		val unavailable = access.folders().single()
		assertEquals(PhoneFolderState.PERMISSION_LOST, unavailable.state)
		try {
			access.list(linked.id)
			fail("lost grant accepted")
		} catch (error: PhoneFolderException) {
			assertEquals("folder_permission_lost", error.reason)
		}
	}

	@Test
	fun unpairReleasesFolderAuthorityAndDurableUploadStaging() = runBlocking {
		File(root, "notes.txt").writeText("private")
		grant(tree, write = true)
		val access = PhoneFolderAccess(context)
		access.link(tree, grantFlags(write = true))
		val durableUpload = File(context.noBackupFilesDir, LocalUploadStore.DIRECTORY).apply { mkdirs() }
		File(durableUpload, "pending").writeText("pending")

		DataSyncService.unpair(context)

		assertTrue(context.contentResolver.persistedUriPermissions.isEmpty())
		assertTrue(access.folders().isEmpty())
		assertFalse(durableUpload.exists())
	}

	@Test
	fun readOnlyGrantNeverExposesWriteActions() = runBlocking {
		File(root, "notes.txt").writeText("private")
		grant(tree, write = false)
		val access = PhoneFolderAccess(context)
		val linked = access.link(tree, grantFlags(write = false))
		val listing = access.list(linked.id)
		val note = listing.entries.single()

		assertFalse(linked.writable)
		assertFalse(listing.directory.canCreate)
		assertFalse(note.canWrite)
		try {
			access.writeText(linked.id, note.uri, "private", "changed")
			fail("read-only document was written")
		} catch (error: PhoneFolderException) {
			assertEquals("folder_read_only", error.reason)
		}
		assertEquals("private", File(root, "notes.txt").readText())
	}

	@Test
	fun concurrentExternalEditIsNeverOverwritten() = runBlocking {
		val local = File(root, "notes.txt").apply { writeText("before") }
		grant(tree, write = true)
		val access = PhoneFolderAccess(context)
		val linked = access.link(tree, grantFlags(write = true))
		val note = access.list(linked.id).entries.single()
		local.writeText("newer external value")

		try {
			access.writeText(linked.id, note.uri, "before", "my stale draft")
			fail("concurrent edit was overwritten")
		} catch (error: PhoneFolderException) {
			assertEquals("document_changed", error.reason)
		}
		assertEquals("newer external value", local.readText())
	}

	@Test
	fun authenticatedFolderStateCorruptionIsReportedAndClearStillReleasesTheGrant() = runBlocking {
		File(root, "notes.txt").writeText("private")
		grant(tree, write = true)
		val access = PhoneFolderAccess(context)
		access.link(tree, grantFlags(write = true))
		val stateFile = File(context.filesDir, SensitiveDraftStore.DIRECTORY).listFiles()!!.single()
		val bytes = stateFile.readBytes()
		bytes[bytes.lastIndex] = (bytes.last().toInt() xor 1).toByte()
		stateFile.writeBytes(bytes)

		try {
			access.folders()
			fail("corrupt folder state was hidden")
		} catch (error: PhoneFolderException) {
			assertEquals("folder_state_unreadable", error.reason)
		}
		PhoneFolderAccess.clear(context)
		assertTrue(context.contentResolver.persistedUriPermissions.isEmpty())
	}

	private fun grant(uri: Uri, write: Boolean) {
		val flags = grantFlags(write) or Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION or Intent.FLAG_GRANT_PREFIX_URI_PERMISSION
		context.grantUriPermission(context.packageName, uri, flags)
	}

	private fun grantFlags(write: Boolean): Int =
		Intent.FLAG_GRANT_READ_URI_PERMISSION or (if (write) Intent.FLAG_GRANT_WRITE_URI_PERMISSION else 0)
}
