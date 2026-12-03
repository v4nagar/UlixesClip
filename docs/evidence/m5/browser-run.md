# M5 real-media browser run (in progress)

Fixture: `.data/fixtures/three-habits.mp4` (93.2 s, 1280x720, **synthesized voice**: human speech is UNVERIFIED).
Account: local throwaway `m5-browser@example.test` (password generated in the page, not stored).

| Step | Result |
|---|---|
| 1 Clean checkout + migrate | PASS in a fresh clone (D:\ulx-clean, port 54330): install, setup:py, dev:db, 6 migrations, `pnpm check`, `pnpm test:db` (logs here). FOUND: embedded Postgres fails under a path with spaces; now a clear error + README note |
| 2 Sign in, workspace, upload | PASS (01) |
| 3 Real stages | PASS: Queued, Transcribing, Finding clips, Rendering previews, Ready in about 70 s; 227 words (reference 226); 2 clips (02, 03) |
| 4 Play clip | PASS: preview-r1.mp4 540x960 plays, currentTime advances (04) |
| 5 Correct, trim, crop, save, refresh | PASS after fix. "3." corrected to "Third," (r2); trim end 67.17 to 60.00 (r3, 37.72 s); manual crop (r4); reload shows r4, preview up to date (06). FOUND: trim inputs had step=0.1 vs 2-decimal values, so the browser blocked every trim (05); fixed to step=0.01 |
| 6 Export fixed revision, edit during export | PASS: export rev 4 queued; cut spurious "1." gave r5 (37.66 s) while rendering |
| 7 Download + decode | PASS: 200, 29.5 MB; h264 1080x1920 30 fps, 1131 frames, 37.70 s (= r4, not r5); AAC 48 kHz; full decode exit 0; SRT has "Third,"; tampered signature returns 403. See export-ffprobe.txt |
| 8 Other tenant | NOT YET RUN in browser (covered by the AUTH-01/02 route sweep test) |
| 9 Delete + cleanup | NOT YET RUN in browser (covered by test_reliability retention/purge tests) |
