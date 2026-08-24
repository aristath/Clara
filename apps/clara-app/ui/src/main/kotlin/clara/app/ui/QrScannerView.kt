package clara.app.ui

import android.hardware.Camera
import android.os.Handler
import android.os.Looper
import android.view.SurfaceHolder
import android.view.SurfaceView
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.viewinterop.AndroidView
import com.google.zxing.BinaryBitmap
import com.google.zxing.DecodeHintType
import com.google.zxing.LuminanceSource
import com.google.zxing.common.HybridBinarizer
import com.google.zxing.qrcode.QRCodeReader
import java.util.concurrent.Executors

/**
 * Live camera preview with QR decode — platform Camera API + ZXing.
 *
 * The 2026 CameraX release (1.4) removed the PreviewView binding API this
 * app was written against; rather than chase that surface, the scanner uses
 * the (deprecated but present and stable) platform camera directly. It is a
 * one-shot pairing surface, not a hot path.
 *
 * Frames arrive as NV21 (Y plane + interleaved VU). ZXing decodes straight
 * from the Y plane (a luminance source over it) — no RGB conversion.
 */
@Composable
fun QrScannerView(
	onResult: (String) -> Unit,
	onCameraError: (String) -> Unit,
	modifier: Modifier = Modifier.fillMaxSize(),
) {
	val main = remember { Handler(Looper.getMainLooper()) }
	val decodeExecutor = remember { Executors.newSingleThreadExecutor() }
	var settled by remember { mutableStateOf(false) }

	AndroidView(
		modifier = modifier,
		factory = {
			val surface = SurfaceView(it)
			var camera: Camera? = null
			var running = true
			var lastDecodeAt = 0L

			fun openCamera(holder: SurfaceHolder) {
				if (camera != null) return
				val cam =
					try {
						Camera.open(backCameraIndex())
					} catch (_: Exception) {
						null
					} ?: run {
						runCatching { Camera.open() }.getOrElse {
							main.post { onCameraError(it.message ?: "camera unavailable") }
							return
						}
					}
				try {
					val params = cam.parameters
					val size =
						params.supportedPreviewSizes
							.firstOrNull { s -> s.width in 480..1280 && s.height in 360..1024 }
							?: params.previewSize
						params.setPreviewSize(size.width, size.height)
						cam.parameters = params
						cam.setPreviewDisplay(holder)
						cam.setPreviewCallback { data, c ->
							if (!running || settled) return@setPreviewCallback
							val now = System.nanoTime()
							if (now - lastDecodeAt < 250_000_000L) return@setPreviewCallback // ~4 fps decode
							lastDecodeAt = now
							val w = c.parameters.previewSize?.width ?: return@setPreviewCallback
							val h = c.parameters.previewSize?.height ?: return@setPreviewCallback
							decodeExecutor.execute {
								val source = Nv21YSource(data, w, h)
								val reader = QRCodeReader()
								val binarized = BinaryBitmap(HybridBinarizer(source))
								val result =
									try {
										reader.decode(binarized, HINTS)
									} catch (_: Exception) {
										null
									}
									reader.reset()
								val raw = result?.text
								if (!raw.isNullOrEmpty()) {
									main.post {
										if (running && !settled) {
											settled = true
											onResult(raw)
										}
									}
								}
							}
						}
						cam.startPreview()
						camera = cam
					} catch (e: Exception) {
						runCatching { cam.release() }
						main.post { onCameraError(e.message ?: "camera failed to start") }
					}
				}

			surface.holder.addCallback(
				object : SurfaceHolder.Callback {
					override fun surfaceCreated(holder: SurfaceHolder) {
						openCamera(holder)
					}

					override fun surfaceChanged(
						holder: SurfaceHolder,
						format: Int,
						width: Int,
						height: Int,
					) = Unit

					override fun surfaceDestroyed(holder: SurfaceHolder) {
						running = false
						runCatching {
							camera?.setPreviewCallback(null)
							camera?.stopPreview()
							camera?.release()
						}
						camera = null
						decodeExecutor.shutdown()
					}
				},
			)
			surface
		},
	)
}

/** Back-camera index (0 if there is exactly one camera). */
private fun backCameraIndex(): Int {
	val info = Camera.CameraInfo()
	for (i in 0 until Camera.getNumberOfCameras()) {
		Camera.getCameraInfo(i, info)
		if (info.facing == Camera.CameraInfo.CAMERA_FACING_BACK) return i
	}
	return 0
}

private val HINTS =
	mapOf<DecodeHintType, Any>(
		DecodeHintType.TRY_HARDER to true,
	)

/**
 * Luminance over the Y plane of an NV21 frame (rows of [width] bytes) —
 * ZXing only needs luminance for QR.
 */
private class Nv21YSource(
	private val nv21: ByteArray,
	width: Int,
	height: Int,
) : LuminanceSource(width, height) {
	// ZXing 3.5 row-based API: the Y plane is rows of `width` bytes.
	override fun getRow(y: Int, row: ByteArray?): ByteArray {
		val target = row ?: ByteArray(width)
		System.arraycopy(nv21, y * width, target, 0, width)
		return target
	}

	override fun getMatrix(): ByteArray = nv21.copyOfRange(0, width * height)
}
