package clara.app.ui.meeting

import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Assertions.assertThrows
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.io.TempDir
import java.io.File
import java.io.RandomAccessFile

class MeetingRecordingStoreTest {
	@TempDir
	lateinit var temporary: File

	@Test
	fun `completed checkpoints survive process interruption while partial audio is rejected`() {
		val now = 1_787_860_000_000L
		val store = MeetingRecordingStore(temporary, now = { now })
		val meeting = store.prepare("Design review")
		checkpoint(store, meeting, 0, 8_000)
		val interrupted = store.prepareSegment(meeting)
		interrupted.partialFile.writeBytes(ByteArray(512))

		val restored = MeetingRecordingStore(temporary, now = { now + 5_000 }).restore()

		assertNull(restored.recording)
		assertEquals(meeting.id, restored.recoverable?.target?.id)
		assertEquals("Design review", restored.recoverable?.target?.title)
		assertEquals(8_000, restored.recoverable?.durationMs)
		assertEquals(1, restored.recoverable?.segments?.size)
		assertFalse(interrupted.partialFile.exists())
		assertFalse(restored.interruptedDraftDiscarded)
	}

	@Test
	fun `a stopped checkpoint transaction is recovered across every publication boundary`() {
		val store = MeetingRecordingStore(temporary)
		val meeting = store.prepare("Transactional")
		val segment = store.prepareSegment(meeting)
		segment.partialFile.writeBytes(ByteArray(2_048))
		File(temporary, "${meeting.id}/segment-0000.checkpoint.json").writeText(
			"""{"index":0,"durationMs":1500,"sizeBytes":2048}""",
		)

		val recovered = store.restore().recoverable

		assertEquals(1_500, recovered?.durationMs)
		assertTrue(recovered?.segments?.single()?.file?.isFile == true)
		assertFalse(segment.partialFile.exists())
		assertFalse(File(temporary, "${meeting.id}/segment-0000.checkpoint.json").exists())
	}

	@Test
	fun `finalized meeting survives recreation and keeps reviewed filename`() {
		val now = 1_787_860_000_000L
		val store = MeetingRecordingStore(temporary, now = { now })
		val meeting = store.prepare("Weekly / planning")
		checkpoint(store, meeting, 0, 12_345)
		val recoverable = store.beginFinalization(meeting)
		val merged = store.mergedPartial(meeting).apply { writeBytes(ByteArray(4_096) { it.toByte() }) }

		val published = store.publish(recoverable.target, merged)
		val renamed = store.rename(published, "Product: decisions?")
		val restored = MeetingRecordingStore(temporary, now = { now + 1_000 }).restore().recording

		assertEquals("Product: decisions?", restored?.title)
		assertEquals("Product- decisions-.m4a", restored?.filename)
		assertEquals(12_345, restored?.durationMs)
		assertEquals(4_096, restored?.sizeBytes)
		assertEquals(MeetingRecordingStore.MIME_TYPE, restored?.mimeType)
		assertEquals(renamed, restored)
		assertTrue(File(temporary, meeting.id).listFiles()?.none { it.name.startsWith("segment-") } == true)
	}

	@Test
	fun `only one private meeting draft can exist`() {
		val store = MeetingRecordingStore(temporary)
		val meeting = store.prepare("One")
		checkpoint(store, meeting, 0, 1_000)

		assertThrows(IllegalStateException::class.java) { store.prepare("Two") }
		assertTrue(store.discard(meeting.id))
		assertEquals("Two", store.prepare("Two").title)
	}

	@Test
	fun `deletion intent resumes instead of finalizing after process interruption`() {
		val store = MeetingRecordingStore(temporary)
		val meeting = store.prepare("Delete me")
		checkpoint(store, meeting, 0, 1_000)
		File(temporary, ".delete-${meeting.id}").writeText(meeting.id)
		val blocked = MeetingRecordingStore(temporary, deleteTree = { false }).restore()
		assertNull(blocked.recording)
		assertNull(blocked.recoverable)
		assertEquals(meeting.id, blocked.cleanupFailedId)
		assertTrue(File(temporary, ".delete-${meeting.id}").isFile)
		assertThrows(IllegalStateException::class.java) { MeetingRecordingStore(temporary, deleteTree = { false }).prepare("Blocked") }

		val restored = MeetingRecordingStore(temporary).restore()

		assertNull(restored.recording)
		assertNull(restored.recoverable)
		assertNull(restored.cleanupFailedId)
		assertFalse(File(temporary, meeting.id).exists())
	}

	@Test
	fun `six hour duration bound prevents a twenty fifth checkpoint`() {
		val store = MeetingRecordingStore(temporary)
		val meeting = store.prepare("Long meeting")
		repeat(24) { index -> checkpoint(store, meeting, index, MeetingRecordingStore.SEGMENT_DURATION_MS) }

		assertEquals(MeetingRecordingStore.MAX_DURATION_MS, store.restore().recoverable?.durationMs)
		assertThrows(IllegalStateException::class.java) { store.prepareSegment(meeting) }
	}

	@Test
	fun `an interruption before a completed second is discarded`() {
		val store = MeetingRecordingStore(temporary)
		val meeting = store.prepare("Too short")
		val segment = store.prepareSegment(meeting)
		segment.partialFile.writeBytes(ByteArray(1_024))

		val restored = store.restore()

		assertNull(restored.recording)
		assertNull(restored.recoverable)
		assertTrue(restored.interruptedDraftDiscarded)
		assertTrue(temporary.listFiles().isNullOrEmpty())
	}

	@Test
	fun `bounds segment duration total bytes and untrusted title`() {
		val store = MeetingRecordingStore(temporary)
		val meeting = store.prepare("  Team\u0000  review / Q3  ")
		assertEquals("Team review / Q3", meeting.title)
		val tooShort = store.prepareSegment(meeting)
		tooShort.partialFile.writeBytes(ByteArray(10))
		assertThrows(IllegalStateException::class.java) { store.finishSegment(tooShort, 249) }
		store.discardPartial(tooShort)

		val tooLarge = store.prepareSegment(meeting)
		RandomAccessFile(tooLarge.partialFile, "rw").use { it.setLength(MeetingRecordingStore.MAX_FILE_BYTES + 1) }
		assertThrows(IllegalStateException::class.java) { store.finishSegment(tooLarge, 1_000) }
	}

	@Test
	fun `stale ready and recoverable recordings are pruned`() {
		var now = 1_000_000L
		val store = MeetingRecordingStore(temporary, now = { now })
		val meeting = store.prepare("Old")
		checkpoint(store, meeting, 0, 1_000)
		now += 8L * 24L * 60L * 60L * 1_000L

		val restored = store.restore()

		assertNull(restored.recording)
		assertNull(restored.recoverable)
		assertTrue(temporary.listFiles().isNullOrEmpty())
	}

	private fun checkpoint(
		store: MeetingRecordingStore,
		meeting: MeetingRecordingTarget,
		index: Int,
		durationMs: Long,
	) {
		val segment = store.prepareSegment(meeting)
		assertEquals(index, segment.index)
		segment.partialFile.writeBytes(ByteArray(2_048 + index))
		store.finishSegment(segment, durationMs)
	}
}
