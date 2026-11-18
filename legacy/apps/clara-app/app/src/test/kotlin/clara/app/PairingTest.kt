package clara.app

import com.google.zxing.BarcodeFormat
import com.google.zxing.qrcode.QRCodeWriter
import java.net.URLEncoder
import org.junit.Assert.*
import org.junit.Test

class PairingTest {
    private val now = 1234000L
    private fun qr(origin: String = "https://clara.example", expires: Long = now + 300000) =
        "clara://pair?url=${URLEncoder.encode(origin,"UTF-8")}&token=${"a".repeat(43)}&exp=$expires"
    @Test fun acceptsOnlyThePublicOriginAndExpiringOneUseToken() {
        val pairing = requireNotNull(Pairing.parse(qr(), now))
        assertEquals(Credentials("https://clara.example"), pairing.credentials)
        assertEquals(now + 300000, pairing.expiresAt)
        assertNull(Pairing.parse(qr(expires = now), now))
        assertNull(Pairing.parse(qr(expires = now - 1), now))
        assertNull(Pairing.parse(qr() + "&bearer=forbidden", now))
        assertNull(Pairing.parse(qr() + "&token=${"b".repeat(43)}", now))
    }
    @Test fun rejectsInsecureOrAmbiguousOrigins() {
        for (origin in listOf("http://clara.example","https://user:password@clara.example","https://clara.example/path","https://clara.example?token=x","https://clara.example#fragment","https://clara.example:0")) {
            assertNull(origin, Pairing.parse(qr(origin), now))
        }
    }
    @Test fun canonicalizesTlsPortsAndHostnameCase() {
        assertEquals("https://clara.example", Pairing.parse(qr("https://CLARA.EXAMPLE:443/"), now)?.credentials?.origin)
        assertEquals("https://localhost:44444", Pairing.parse(qr("https://localhost:44444"), now)?.credentials?.origin)
    }
    @Test fun privilegesAreRestrictedToTheExactOrigin() {
        val target = Credentials("https://clara.example")
        assertTrue(target.owns("https://clara.example/app/chat?session=123"))
        for (url in listOf("https://clara.example.evil.test/","https://evil.test/?https://clara.example","https://clara.example:444/","http://clara.example/","file:///etc/passwd","data:text/html,hello","https://user@clara.example/")) assertFalse(url,target.owns(url))
    }
    @Test fun rejectsUnscopedNativePaths() {
        for (path in listOf("https://other.example","//other.example/","relative")) {
            assertThrows(IllegalArgumentException::class.java) { Credentials("https://clara.example").url(path) }
        }
    }
    @Test fun cameraDecoderReadsTheActualGeneratedQrPixels() {
        val raw = qr()
        val matrix = QRCodeWriter().encode(raw, BarcodeFormat.QR_CODE, 600, 600)
        val luminance = ByteArray(matrix.width * matrix.height) { index ->
            if (matrix[index % matrix.width, index / matrix.width]) 0 else 255.toByte()
        }
        assertEquals(raw, QrDecoder.decode(luminance,matrix.width,matrix.height))
        assertNull(QrDecoder.decode(ByteArray(640*480) {255.toByte()},640,480))
    }
}
