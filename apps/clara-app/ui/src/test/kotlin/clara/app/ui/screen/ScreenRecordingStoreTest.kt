package clara.app.ui.screen

import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Assertions.assertThrows
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.io.TempDir
import java.io.File

class ScreenRecordingStoreTest {
	@TempDir
	lateinit var temporary: File

	@Test
	fun `finished recording survives recreation with exact metadata`() {
		val createdAt = 1_787_860_000_000L
		val store = ScreenRecordingStore(temporary, now = { createdAt })
		val target = store.prepare(1_080, 1_920)
		target.partialFile.writeBytes(ByteArray(16_384) { it.toByte() })

		val finished = store.finish(target, 12_345)
		val restored = ScreenRecordingStore(temporary, now = { createdAt + 5_000 }).restore()

		assertEquals(finished.id, restored.recording?.id)
		assertEquals(12_345, restored.recording?.durationMs)
		assertEquals(16_384, restored.recording?.sizeBytes)
		assertEquals(1_080, restored.recording?.width)
		assertEquals(1_920, restored.recording?.height)
		assertEquals("video/mp4", restored.recording?.mimeType)
		assertTrue(restored.recording?.filename?.startsWith("Screen recording ") == true)
		assertFalse(restored.interruptedRecordingDiscarded)
	}

	@Test
	fun `interrupted and stale recordings are deleted instead of exposed`() {
		var now = 1_000_000L
		val interruptedStore = ScreenRecordingStore(File(temporary, "interrupted"), now = { now })
		val interrupted = interruptedStore.prepare(720, 1_280)
		interrupted.partialFile.writeBytes(ByteArray(1_024))
		val recovered = ScreenRecordingStore(File(temporary, "interrupted"), now = { now }).restore()
		assertNull(recovered.recording)
		assertTrue(recovered.interruptedRecordingDiscarded)
		assertFalse(interrupted.partialFile.exists())

		val staleStore = ScreenRecordingStore(File(temporary, "stale"), now = { now })
		val target = staleStore.prepare(720, 1_280)
		target.partialFile.writeBytes(ByteArray(1_024))
		staleStore.finish(target, 1_000)
		now += 8L * 24L * 60L * 60L * 1_000L
		assertNull(staleStore.restore().recording)
	}

	@Test
	fun `invalid dimensions empty captures and short captures never publish`() {
		val store = ScreenRecordingStore(temporary)
		assertThrows(IllegalStateException::class.java) { store.prepare(1_079, 1_920) }
		val empty = store.prepare(1_080, 1_920)
		assertThrows(IllegalStateException::class.java) { store.finish(empty, 1_000) }

		val shortStore = ScreenRecordingStore(File(temporary, "short"))
		val short = shortStore.prepare(720, 1_280)
		short.partialFile.writeBytes(ByteArray(1_024))
		assertThrows(IllegalStateException::class.java) { shortStore.finish(short, ScreenRecordingStore.MIN_DURATION_MS - 1) }
	}

	@Test
	fun `deletion intent resumes after process interruption`() {
		val store = ScreenRecordingStore(temporary)
		val target = store.prepare(720, 1_280)
		target.partialFile.writeBytes(ByteArray(4_096))
		val recording = store.finish(target, 1_000)
		File(temporary, ".delete-${recording.id}").writeText(recording.id)
		val blocked = ScreenRecordingStore(temporary, deleteTree = { false }).restore()
		assertNull(blocked.recording)
		assertEquals(recording.id, blocked.cleanupFailedId)
		assertTrue(File(temporary, ".delete-${recording.id}").isFile)
		assertThrows(IllegalStateException::class.java) { ScreenRecordingStore(temporary, deleteTree = { false }).prepare(720, 1_280) }

		val restored = ScreenRecordingStore(temporary).restore()

		assertNull(restored.recording)
		assertNull(restored.cleanupFailedId)
		assertFalse(File(temporary, recording.id).exists())
	}

	@Test
	fun `encoder dimensions preserve aspect ratio cap and even pixels`() {
		assertEquals(RecordingDimensions(864, 1_920), recordingDimensions(1_080, 2_400))
		assertEquals(RecordingDimensions(1_920, 1_080), recordingDimensions(2_400, 1_350))
		val odd = recordingDimensions(1_001, 1_777)
		assertEquals(0, odd.width % 2)
		assertEquals(0, odd.height % 2)
		assertTrue(maxOf(odd.width, odd.height) <= 1_920)
		assertEquals(2_500_000, videoBitRate(RecordingDimensions(720, 1_280)))
		assertEquals(5_000_000, videoBitRate(RecordingDimensions(1_080, 1_920)))
	}
}
