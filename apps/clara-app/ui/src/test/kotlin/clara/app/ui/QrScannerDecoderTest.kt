package clara.app.ui

import com.google.zxing.BarcodeFormat
import com.google.zxing.qrcode.QRCodeWriter
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Test

class QrScannerDecoderTest {
	@Test
	fun `decodes a real Clara QR from a padded CameraX luminance plane`() {
		val payload =
			"clara-pipe://v4?pk=AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8%3D&url=wss%3A%2F%2Fclara.example.invalid%2Fapi%2Fpipe%2Fws&user=user-1&bearer=pairing_token_1234567890&token=pairing_token_1234567890&exp=1999999999999"
		val width = 640
		val height = 640
		val rowStride = width + 19
		val bits = QRCodeWriter().encode(payload, BarcodeFormat.QR_CODE, width, height)
		val luminance = ByteArray(rowStride * height) { 0x55 }
		for (y in 0 until height) {
			for (x in 0 until width) {
				luminance[y * rowStride + x] = if (bits[x, y]) 0 else 0xff.toByte()
			}
		}

		assertEquals(payload, decodeQrLuminance(luminance, width, height, rowStride))
	}

	@Test
	fun `rejects malformed CameraX plane geometry`() {
		assertNull(decodeQrLuminance(ByteArray(10), width = 20, height = 20, rowStride = 10))
		assertNull(decodeQrLuminance(ByteArray(10), width = 0, height = 20, rowStride = 20))
	}
}
