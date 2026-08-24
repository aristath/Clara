package clara.app.system.files

import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.io.TempDir
import java.io.File
import java.io.IOException
import java.nio.file.Path
import java.security.MessageDigest
import java.util.Base64
import kotlin.test.assertContentEquals
import kotlin.test.assertEquals

class PipeFileTransferTest {
	@TempDir
	lateinit var temporary: Path

	@Test
	fun `publishes only a complete verified file`() =
		runTest {
			val bytes = ByteArray(400_000) { (it % 251).toByte() }
			val remote = RemoteFile(RemoteFileSource.WORKSPACE, "maps/route.bin")
			val transfer =
				PipeFileTransfer(temporary.toFile()) { request, offset, emit ->
					assertEquals(remote, request)
					assertEquals(0, offset)
					emit(chunk(remote, 0, bytes.copyOfRange(0, 200_000), metadata = true, size = bytes.size.toLong()))
					emit(chunk(remote, 200_000, bytes.copyOfRange(200_000, bytes.size)))
					emit(final(remote, bytes.size.toLong(), bytes))
				}

			val downloaded = transfer.download(remote, sha256(bytes))

			assertEquals("route.bin", downloaded.displayName)
			assertEquals("application/octet-stream", downloaded.mimeType)
			assertEquals(bytes.size.toLong(), downloaded.sizeBytes)
			assertContentEquals(bytes, downloaded.file.readBytes())
			assertFalse(temporary.toFile().walk().any { it.name.endsWith(".part") })
		}

	@Test
	fun `retains an interrupted partial and resumes at its exact offset`() =
		runTest {
			val bytes = "resumable payload".toByteArray()
			val remote = RemoteFile(RemoteFileSource.ASSET, "asset-123")
			val offsets = mutableListOf<Long>()
			var invocation = 0
			val transfer =
				PipeFileTransfer(temporary.toFile()) { _, offset, emit ->
					offsets += offset
					invocation += 1
					if (invocation == 1) {
						emit(chunk(remote, 0, bytes.copyOfRange(0, 5), metadata = true, size = bytes.size.toLong()))
						throw IOException("network vanished")
					}
					emit(chunk(remote, offset, bytes.copyOfRange(offset.toInt(), bytes.size), metadata = true, size = bytes.size.toLong()))
					emit(final(remote, bytes.size.toLong(), bytes))
				}

			assertTrue(runCatching { transfer.download(remote) }.exceptionOrNull() is IOException)
			val downloaded = transfer.download(remote)

			assertEquals(listOf(0L, 5L), offsets)
			assertContentEquals(bytes, downloaded.file.readBytes())
		}

	@Test
	fun `checksum mismatch discards stale bytes and retries once from zero`() =
		runTest {
			val expected = "correct content".toByteArray()
			val corrupt = "corrupt content".toByteArray()
			val remote = RemoteFile(RemoteFileSource.WORKSPACE, "note.txt")
			val offsets = mutableListOf<Long>()
			val transfer =
				PipeFileTransfer(temporary.toFile()) { _, offset, emit ->
					offsets += offset
					val bytes = if (offsets.size == 1) corrupt else expected
					emit(chunk(remote, offset, bytes, metadata = true, size = bytes.size.toLong()))
					emit(final(remote, bytes.size.toLong(), bytes))
				}

			val downloaded = transfer.download(remote, sha256(expected))

			assertEquals(listOf(0L, 0L), offsets)
			assertContentEquals(expected, downloaded.file.readBytes())
		}

	@Test
	fun `protocol corruption removes the partial file`() =
		runTest {
			val remote = RemoteFile(RemoteFileSource.WORKSPACE, "note.txt")
			val transfer =
				PipeFileTransfer(temporary.toFile()) { _, _, emit ->
					emit(chunk(remote, 9, "bad".toByteArray(), metadata = true, size = 3))
				}

			val error = runCatching { transfer.download(remote) }.exceptionOrNull() as FileTransferException

			assertEquals("non_contiguous_offset", error.reason)
			assertFalse(temporary.toFile().walk().any { it.name.endsWith(".part") })
		}

	@Test
	fun `oversized and malformed chunks are rejected`() =
		runTest {
			val remote = RemoteFile(RemoteFileSource.ASSET, "asset-oversized")
			val transfer =
				PipeFileTransfer(temporary.toFile()) { _, _, emit ->
					emit(
						buildJsonObject {
							put("t", "file.chunk")
							put("source", "asset")
							put("assetId", remote.key)
							put("offset", 0)
							put("data", Base64.getEncoder().encodeToString(ByteArray(PipeFileTransfer.MAX_CHUNK_BYTES + 1)))
						},
					)
				}

			val error = runCatching { transfer.download(remote) }.exceptionOrNull() as FileTransferException
			assertEquals("chunk_too_large", error.reason)
			assertTrue(temporary.toFile().walk().none { it.name.endsWith(".part") })
		}

	@Test
	fun `remote filename cannot escape its private transfer directory`() =
		runTest {
			val bytes = "safe".toByteArray()
			val remote = RemoteFile(RemoteFileSource.ASSET, "hostile-name")
			val transfer =
				PipeFileTransfer(temporary.toFile()) { _, _, emit ->
					emit(chunk(remote, 0, bytes, metadata = true, size = bytes.size.toLong(), filename = ".."))
					emit(final(remote, bytes.size.toLong(), bytes, filename = ".."))
				}

			val downloaded = transfer.download(remote)

			assertEquals("download", downloaded.displayName)
			assertTrue(downloaded.file.canonicalPath.startsWith(temporary.toFile().canonicalPath + File.separator))
			assertContentEquals(bytes, downloaded.file.readBytes())
		}

	private fun chunk(
		remote: RemoteFile,
		offset: Long,
		bytes: ByteArray,
		metadata: Boolean = false,
		size: Long = 0,
		filename: String = remote.key.substringAfterLast('/'),
	) = buildJsonObject {
		put("t", "file.chunk")
		put("source", remote.source.wireName)
		put(if (remote.source == RemoteFileSource.ASSET) "assetId" else "path", remote.key)
		put("offset", offset)
		put("data", Base64.getEncoder().encodeToString(bytes))
		if (metadata) {
			put("filename", filename)
			put("mimeType", "application/octet-stream")
			put("sizeBytes", size)
		}
	}

	private fun final(
		remote: RemoteFile,
		offset: Long,
		wholeFile: ByteArray,
		filename: String = remote.key.substringAfterLast('/'),
	) = buildJsonObject {
		put("t", "file.chunk")
		put("source", remote.source.wireName)
		put(if (remote.source == RemoteFileSource.ASSET) "assetId" else "path", remote.key)
		put("offset", offset)
		put("data", "")
		put("filename", filename)
		put("mimeType", "application/octet-stream")
		put("sizeBytes", wholeFile.size)
		put("final", true)
		put("fileSha256", sha256(wholeFile))
	}

	private fun sha256(bytes: ByteArray): String =
		MessageDigest.getInstance("SHA-256").digest(bytes).joinToString("") { "%02x".format(it) }
}
