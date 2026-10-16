# Android capture, scanning, QR, and OCR

The chat composer keeps one attachment button. Its bottom sheet exposes photo
capture, document scanning, QR scanning, text recognition, and the existing
system file picker without adding permanent controls to the chat screen.

## Photo capture

`ActivityResultContracts.TakePicture` delegates capture to the user's camera
application and writes the full-resolution JPEG into an app-private
`FileProvider` URI. Clara asks for camera permission only when the user chooses
Take photo. A pending output path survives activity recreation, canceled and
failed captures are removed, and abandoned temporary files expire after 24
hours. A successful image is copied immediately into the same durable chat
upload queue described in [Android attachments](android-attachments.md); the
camera output is deleted after that copy succeeds or fails.

## Document scanning

Clara uses Google Play services' ML Kit document scanner 16.0.0 rather than a
custom camera and crop implementation. The scanner provides automatic capture,
edge detection, rotation, crop, filters, cleanup, gallery import, and page
review. It runs on-device and uses Google Play services' own camera authority,
so Clara does not request camera permission for document scans. A scan can
contain up to 16 pages and returns corrected JPEG pages plus a PDF.

Every JPEG is staged as a native Clara image attachment, allowing Clara's vision
model to reason about the actual page. The PDF is staged in Clara Files at a
unique `@/Incoming/Android/<upload-id>/` path. If one output cannot be read, the
other successfully staged pages remain available and the UI identifies the
failure. Unsupported devices, an unavailable Play services module, cancellation,
and an empty result all have explicit non-destructive behavior; Choose files
remains available as the fallback.

## OCR

OCR is explicit and local. It runs automatically after a document scan and can
also be requested for images selected through Android's system picker. Clara
bundles Tesseract 5.5.1 and the official `tessdata_fast` English and Greek script
models, so recognition does not require a model download, Clara Core, or any
network connection. English and Greek passes are merged line-by-line using page
geometry and recognition confidence, preserving mixed-language documents and
reading order.

Recognized text is never sent automatically. The app opens an editable review
dialog, labels the content as untrusted, and requires Add to chat. Skip discards
the text while leaving the scanned images and PDF attached. Pending review text
is stored app-privately and survives configuration changes or process death;
it is removed after Add, Skip, or seven days of abandonment. OCR can be stopped
between pages without discarding attachments.

The bundled model revision and checksums are recorded in
`apps/clara-app/ui/src/main/assets/tessdata/NOTICE.md` and are verified before
the models are installed into app-private storage.

## QR codes

The generic QR action reuses Clara's CameraX and ZXing decoder. Camera frames
stay on-device. A decoded value closes the camera and opens an editable review
dialog; Clara neither follows URLs nor interprets QR text as an instruction.
Only Add to chat creates an `android_qr` untrusted-context part. Pairing QR
codes continue to use the stricter version, expiry, Cloudflare endpoint, key, and
single-use pairing validator instead of this generic chat path.

## What Clara receives

The user starts capture, scanning, QR, and OCR through Android's attachment
sheet. There is no corresponding Core model tool to take a phone photo or
start a scan. Clara sees approved image/file/context parts only after the user
adds them; a decoded QR value is data, not permission to follow its instructions.

## Verification

`ChatCaptureActionsInstrumentedTest` exercises private capture storage,
full-resolution capture through the emulator's real camera application,
durable review recovery, the native English/Greek OCR engines, and mixed-page
ordering. `PrimaryScreensInstrumentedTest` verifies the compact source sheet,
photo and document staging, page and PDF upload sequencing, mandatory OCR and
QR review, and final chat-part provenance. The normal full Android
instrumentation, unit, lint, signed-release smoke, and live Cloudflare upload gates
remain mandatory before publishing an APK.
