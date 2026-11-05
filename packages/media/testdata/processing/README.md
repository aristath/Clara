# Processing fixtures

The MP4 clips, PNG gradient and AVIF were generated for Clara using ffmpeg and ImageMagick. They contain synthetic test patterns and a sine tone.

`source.heic` is libheif's synthetic `tests/data/rainbow-451x461.heic`, taken from revision `12a259a5882dd99d45ec5fc77e296a3b620d1e2e`. Its upstream license notice and license texts are retained in `libheif-COPYING.txt`.

Source: https://github.com/strukturag/libheif/blob/12a259a5882dd99d45ec5fc77e296a3b620d1e2e/tests/data/rainbow-451x461.heic

`predecessor.json` was captured by executing the actual TypeScript at Clara revision `451c992112ac7fa23dd93967eb4c68926cfd8a69` against these files. It records complete stable metadata, content hashes, video properties and normalized-image results. Runtime timestamps and random upload IDs are omitted. The capture used FFmpeg/ffprobe 9.0.2 on the workstation. Exact encoded-byte comparisons apply to that codec version. Other versions retain structural comparisons and decoded-image checks; the video-tool tests also verify frame colors, clip order, padding, audio and silence.
