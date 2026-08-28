package clara.app.ui.voice

import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Assertions.assertThrows
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.io.TempDir
import java.io.File

class VoiceNoteCaptureStoreTest {
	@TempDir
	lateinit var temporary: File

	@Test
	fun `finished note survives recreation with exact metadata`() {
		val createdAt = 1_787_860_000_000L
		val store = VoiceNoteCaptureStore(temporary, now = { createdAt })
		val target = store.prepare()
		target.partialFile.writeBytes(ByteArray(4_096) { it.toByte() })

		val finished = store.finish(target, 12_345)
		val restored = VoiceNoteCaptureStore(temporary, now = { createdAt + 5_000 }).restore()

		assertEquals(finished.id, restored.note?.id)
		assertEquals(12_345, restored.note?.durationMs)
		assertEquals(4_096, restored.note?.sizeBytes)
		assertEquals("audio/mp4", restored.note?.mimeType)
		assertTrue(restored.note?.filename?.startsWith("Voice note ") == true)
		assertFalse(restored.interruptedRecordingDiscarded)
	}

	@Test
	fun `an interrupted recording is discarded instead of presented as valid audio`() {
		val store = VoiceNoteCaptureStore(temporary)
		val target = store.prepare()
		target.partialFile.writeBytes(ByteArray(1_024))

		val restored = VoiceNoteCaptureStore(temporary).restore()

		assertNull(restored.note)
		assertTrue(restored.interruptedRecordingDiscarded)
		assertFalse(target.partialFile.exists())
	}

	@Test
	fun `only one review draft can exist and discard releases it`() {
		val store = VoiceNoteCaptureStore(temporary)
		val target = store.prepare()
		target.partialFile.writeBytes(ByteArray(2_048))
		val note = store.finish(target, 2_000)

		assertThrows(IllegalStateException::class.java) { store.prepare() }
		assertTrue(store.discard(note.id))
		assertTrue(store.prepare().partialFile.isFile)
	}

	@Test
	fun `deletion intent resumes after process interruption`() {
		val store = VoiceNoteCaptureStore(temporary)
		val target = store.prepare()
		target.partialFile.writeBytes(ByteArray(2_048))
		val note = store.finish(target, 2_000)
		File(temporary, ".delete-${note.id}").writeText(note.id)
		val blocked = VoiceNoteCaptureStore(temporary, deleteTree = { false }).restore()
		assertNull(blocked.note)
		assertEquals(note.id, blocked.cleanupFailedId)
		assertTrue(File(temporary, ".delete-${note.id}").isFile)
		assertThrows(IllegalStateException::class.java) { VoiceNoteCaptureStore(temporary, deleteTree = { false }).prepare() }

		val restored = VoiceNoteCaptureStore(temporary).restore()

		assertNull(restored.note)
		assertNull(restored.cleanupFailedId)
		assertFalse(File(temporary, note.id).exists())
	}

	@Test
	fun `too-short and empty captures never become reviewable notes`() {
		val emptyStore = VoiceNoteCaptureStore(File(temporary, "empty"))
		val empty = emptyStore.prepare()
		assertThrows(IllegalStateException::class.java) { emptyStore.finish(empty, 1_000) }

		val shortStore = VoiceNoteCaptureStore(File(temporary, "short"))
		val short = shortStore.prepare()
		short.partialFile.writeBytes(ByteArray(10))
		assertThrows(IllegalStateException::class.java) { shortStore.finish(short, 499) }
	}

	@Test
	fun `stale drafts are pruned`() {
		var now = 1_000_000L
		val store = VoiceNoteCaptureStore(temporary, now = { now })
		val target = store.prepare()
		target.partialFile.writeBytes(ByteArray(2_048))
		store.finish(target, 1_000)
		now += 8L * 24L * 60L * 60L * 1_000L

		val restored = store.restore()

		assertNull(restored.note)
		assertFalse(restored.interruptedRecordingDiscarded)
		assertTrue(temporary.listFiles().isNullOrEmpty())
	}
}
