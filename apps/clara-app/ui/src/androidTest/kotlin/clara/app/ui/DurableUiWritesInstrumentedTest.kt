package clara.app.ui

import androidx.test.ext.junit.runners.AndroidJUnit4
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import java.util.Collections
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

@RunWith(AndroidJUnit4::class)
class DurableUiWritesInstrumentedTest {
	@Test
	fun rapidTypingStartsEveryAcceptedEditInOrderAndLeavesTheNewestValueLast() {
		val firstStarted = CountDownLatch(1)
		val releaseFirst = CountDownLatch(1)
		val latestFinished = CountDownLatch(1)
		val written = Collections.synchronizedList(mutableListOf<Int>())

		DurableUiWrites.launch {
			written += 1
			firstStarted.countDown()
			withContext(Dispatchers.IO) { releaseFirst.await(5, TimeUnit.SECONDS) }
		}
		assertTrue(firstStarted.await(5, TimeUnit.SECONDS))
		DurableUiWrites.launch { written += 2 }
		DurableUiWrites.launch {
			written += 3
			latestFinished.countDown()
		}

		releaseFirst.countDown()
		assertTrue(latestFinished.await(5, TimeUnit.SECONDS))
		assertEquals(listOf(1, 2, 3), written.toList())
	}

	@Test
	fun anUnrelatedFieldCanPersistWhileAnotherFieldIsStillWriting() {
		val firstStarted = CountDownLatch(1)
		val releaseFirst = CountDownLatch(1)
		val otherFinished = CountDownLatch(1)

		DurableUiWrites.launch {
			firstStarted.countDown()
			withContext(Dispatchers.IO) { releaseFirst.await(5, TimeUnit.SECONDS) }
		}
		assertTrue(firstStarted.await(5, TimeUnit.SECONDS))
		DurableUiWrites.launch { otherFinished.countDown() }

		assertTrue(otherFinished.await(5, TimeUnit.SECONDS))
		releaseFirst.countDown()
	}
}
