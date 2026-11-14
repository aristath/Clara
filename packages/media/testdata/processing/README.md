# Processing fixtures

The MP4 clips, PNG gradient and AVIF were generated for Clara using ffmpeg and ImageMagick. They contain synthetic test patterns and a sine tone.

`source.heic` is libheif's synthetic `tests/data/rainbow-451x461.heic`, taken from revision `12a259a5882dd99d45ec5fc77e296a3b620d1e2e`. Its upstream license notice and license texts are retained in `libheif-COPYING.txt`.

Source: https://github.com/strukturag/libheif/blob/12a259a5882dd99d45ec5fc77e296a3b620d1e2e/tests/data/rainbow-451x461.heic

Current native processing tests use these disposable files to check dimensions,
metadata, clip order, padding, audio/silence, image normalization, cancellation and
publication recovery. The files are test inputs, not a retained historical-source
runner or frozen output inventory. See [processing tests](../../processing_test.go).
