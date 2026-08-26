package clara.app.ui.assistant

import android.app.StatusBarManager
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Test

class QuickSettingsTileRequestTest {
	@Test
	fun `maps every platform result without claiming an error added the tile`() {
		assertEquals(
			QuickSettingsTileRequest.ADDED,
			quickSettingsTileRequest(StatusBarManager.TILE_ADD_REQUEST_RESULT_TILE_ADDED),
		)
		assertEquals(
			QuickSettingsTileRequest.ALREADY_ADDED,
			quickSettingsTileRequest(StatusBarManager.TILE_ADD_REQUEST_RESULT_TILE_ALREADY_ADDED),
		)
		assertEquals(
			QuickSettingsTileRequest.NOT_ADDED,
			quickSettingsTileRequest(StatusBarManager.TILE_ADD_REQUEST_RESULT_TILE_NOT_ADDED),
		)
		assertEquals(QuickSettingsTileRequest.UNAVAILABLE, quickSettingsTileRequest(Int.MIN_VALUE))
	}
}
