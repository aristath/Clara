package clara.app.ui.meeting

import android.media.MediaCodec
import android.media.MediaExtractor
import android.media.MediaFormat
import android.media.MediaMuxer
import java.io.File
import java.nio.ByteBuffer

/** Joins identically encoded AAC/M4A checkpoints without decoding private audio. */
internal object MeetingAudioMuxer {
	fun merge(
		segments: List<MeetingSegment>,
		output: File,
	) {
		require(segments.isNotEmpty()) { "No meeting audio was recorded" }
		output.delete()
		var muxer: MediaMuxer? = null
		var started = false
		try {
			val firstFormat = audioFormat(segments.first().file)
			val expectedMime = firstFormat.getString(MediaFormat.KEY_MIME)
			require(expectedMime?.startsWith("audio/") == true) { "Meeting segment has no audio" }
			val sampleRate = firstFormat.integer(MediaFormat.KEY_SAMPLE_RATE) ?: 48_000
			val channelCount = firstFormat.integer(MediaFormat.KEY_CHANNEL_COUNT)
			val frameDurationUs = (1_024_000_000L / sampleRate.coerceAtLeast(1)).coerceAtLeast(1L)
			val bufferSize = (firstFormat.integer(MediaFormat.KEY_MAX_INPUT_SIZE) ?: DEFAULT_BUFFER_BYTES).coerceIn(DEFAULT_BUFFER_BYTES, MAX_BUFFER_BYTES)
			val buffer = ByteBuffer.allocateDirect(bufferSize)
			val writer = MediaMuxer(output.absolutePath, MediaMuxer.OutputFormat.MUXER_OUTPUT_MPEG_4)
			muxer = writer
			val outputTrack = writer.addTrack(firstFormat)
			writer.start()
			started = true
			var nextPresentationUs = 0L
			var lastPresentationUs = -1L
			segments.sortedBy(MeetingSegment::index).forEach { segment ->
				val extractor = MediaExtractor()
				try {
					extractor.setDataSource(segment.file.absolutePath)
					val inputTrack = extractor.audioTrack()
					require(inputTrack >= 0) { "Meeting segment has no audio" }
					val format = extractor.getTrackFormat(inputTrack)
					require(format.getString(MediaFormat.KEY_MIME) == expectedMime) { "Meeting audio encoding changed between segments" }
					require(format.integer(MediaFormat.KEY_SAMPLE_RATE) == sampleRate) { "Meeting audio sample rate changed between segments" }
					require(format.integer(MediaFormat.KEY_CHANNEL_COUNT) == channelCount) { "Meeting audio channels changed between segments" }
					extractor.selectTrack(inputTrack)
					var firstSampleUs = -1L
					var wroteSample = false
					while (true) {
						buffer.clear()
						val size = extractor.readSampleData(buffer, 0)
						if (size < 0) break
						val sourceTimeUs = extractor.sampleTime
						if (firstSampleUs < 0L) firstSampleUs = sourceTimeUs.coerceAtLeast(0L)
						val relativeUs = (sourceTimeUs - firstSampleUs).coerceAtLeast(0L)
						val presentationUs = maxOf(nextPresentationUs + relativeUs, lastPresentationUs + 1L)
						val sampleFlags = extractor.sampleFlags
						require(sampleFlags and MediaExtractor.SAMPLE_FLAG_ENCRYPTED == 0) { "Encrypted meeting audio cannot be finalized" }
						val codecFlags =
							(if (sampleFlags and MediaExtractor.SAMPLE_FLAG_SYNC != 0) MediaCodec.BUFFER_FLAG_KEY_FRAME else 0) or
								(if (sampleFlags and MediaExtractor.SAMPLE_FLAG_PARTIAL_FRAME != 0) MediaCodec.BUFFER_FLAG_PARTIAL_FRAME else 0)
						val info = MediaCodec.BufferInfo().apply {
							set(0, size, presentationUs, codecFlags)
						}
						writer.writeSampleData(outputTrack, buffer, info)
						lastPresentationUs = presentationUs
						wroteSample = true
						extractor.advance()
					}
					require(wroteSample) { "Meeting segment contains no audio samples" }
					nextPresentationUs = lastPresentationUs + frameDurationUs
				} finally {
					extractor.release()
				}
			}
		} catch (error: Throwable) {
			output.delete()
			throw error
		} finally {
			if (started) runCatching { muxer?.stop() }
			runCatching { muxer?.release() }
		}
		check(output.isFile && output.length() > 0L) { "Meeting audio could not be finalized" }
	}

	private fun audioFormat(file: File): MediaFormat {
		val extractor = MediaExtractor()
		return try {
			extractor.setDataSource(file.absolutePath)
			val track = extractor.audioTrack()
			require(track >= 0) { "Meeting segment has no audio" }
			extractor.getTrackFormat(track)
		} finally {
			extractor.release()
		}
	}

	private fun MediaExtractor.audioTrack(): Int =
		(0 until trackCount).firstOrNull { getTrackFormat(it).getString(MediaFormat.KEY_MIME)?.startsWith("audio/") == true } ?: -1

	private fun MediaFormat.integer(key: String): Int? = if (containsKey(key)) getInteger(key) else null

	private const val DEFAULT_BUFFER_BYTES = 1024 * 1024
	private const val MAX_BUFFER_BYTES = 4 * 1024 * 1024
}
