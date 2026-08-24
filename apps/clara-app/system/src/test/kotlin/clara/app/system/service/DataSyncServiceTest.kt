package clara.app.system.service

import kotlinx.coroutines.asCoroutineDispatcher
import kotlinx.coroutines.runBlocking
import org.junit.jupiter.api.Test
import java.util.concurrent.Executors
import kotlin.test.assertTrue

class DataSyncServiceTest {
	@Test
	fun `pipe operations leave the caller thread`() {
		val caller = Executors.newSingleThreadExecutor { task -> Thread(task, "android-main-test") }.asCoroutineDispatcher()
		val pipe = Executors.newSingleThreadExecutor { task -> Thread(task, "clara-pipe-io-test") }.asCoroutineDispatcher()
		try {
			runBlocking(caller) {
				assertTrue(Thread.currentThread().name.startsWith("android-main-test"))
				val result = performPipeIo(pipe) { Thread.currentThread().name }
				assertTrue(result.startsWith("clara-pipe-io-test"))
				assertTrue(Thread.currentThread().name.startsWith("android-main-test"))
			}
		} finally {
			caller.close()
			pipe.close()
		}
	}
}
