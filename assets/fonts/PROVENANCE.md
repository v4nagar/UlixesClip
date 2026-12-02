# Bundled fonts

Used by the render worker for burned captions (libass) and for caption measurement (HarfBuzz). Preview and
export use these same files. Licensed under the SIL Open Font License 1.1 ([OFL.txt](OFL.txt)); redistribution
with the software is permitted.

| File | Family | Source | SHA-256 |
|---|---|---|---|
| NotoSans-Bold.ttf | Noto Sans (Latin, Greek, Cyrillic) | https://github.com/notofonts/notofonts.github.io/raw/main/fonts/NotoSans/hinted/ttf/NotoSans-Bold.ttf | 1df075a380fc7cb898acf64c1f7b3b4dd780de3caa860178bf929de35817a913 |
| NotoSansDevanagari-Bold.ttf | Noto Sans Devanagari | https://github.com/notofonts/notofonts.github.io/raw/main/fonts/NotoSansDevanagari/hinted/ttf/NotoSansDevanagari-Bold.ttf | 6a09c8d797cfc803d32cdc731e809424d74cbaff59f503de34ade421a08e5bc2 |

Retrieved 2026-12-03. `OFL.txt` from https://raw.githubusercontent.com/notofonts/latin-greek-cyrillic/main/OFL.txt.

# Bundled models (`assets/models`)

| File | Purpose | Source | License | SHA-256 |
|---|---|---|---|---|
| face_detection_yunet_2023mar.onnx | Face detection for automatic framing (OpenCV `FaceDetectorYN`) | https://github.com/opencv/opencv_zoo/raw/main/models/face_detection_yunet/face_detection_yunet_2023mar.onnx | MIT ([YUNET_LICENSE](../models/YUNET_LICENSE)) | 8f2383e4dd3cfbb4553ea8718107fc0423210dc964f9f4280604804ed2552fa4 |

# Test fixtures (`fixtures/images`)

| File | Purpose | Source | License | SHA-256 |
|---|---|---|---|---|
| portrait-nasa-pd.jpg | Face for the automatic-framing test (composited onto synthetic shots) | NASA portrait of Neil Armstrong (1969) via Wikimedia Commons, downscaled to 480 px | Public domain (work of NASA, a US federal agency) | 52463f21017a15d6723e613723a2c0e2fb02ca657068aa62fd515e9b9c48a679 |
