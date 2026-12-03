# corner-shop.m4a

Small AVS3-P3 (AV3A) fixture for the native decoder tests.

- Audio: “Corner Shop” from _Soft Rooms BGM Loops_ by Sheetwise Studio,
  dedicated to the public domain under **CC0 1.0**
  (<https://creativecommons.org/publicdomain/zero/1.0/>).
- Excerpt: the first 2.0 seconds, resampled to 48 kHz, stereo, 16-bit PCM.
- Encoding: AVS3A reference encoder (stereo, 128 kbps), then muxed into MP4.
- Decoded reference: 94 frames, 96,256 samples, 48 kHz stereo.

`corner-shop-reference.pcm` is the interleaved 16-bit PCM produced by the
AVS3A C reference decoder for the same bitstream. The test compares the Rust
decoder against it with tolerances for cross-implementation float/FFT
differences: at least 30 dB SNR, per-channel correlation above 0.999, and a
maximum sample difference of 8192. On this excerpt the observed values are
about 36 dB, >0.9998 correlation, and a maximum difference of 3779.

The source audio is CC0; these files only exist to exercise the AV3A decoder
with a real bitstream.
