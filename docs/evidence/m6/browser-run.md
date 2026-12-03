# M6 workspace features — browser run (2026-12-03)

Account: local throwaway `m5-browser@example.test` (owner of "M5 Browser Run"). Fixtures: `.data/fixtures/sample-45s.mp4` (no speech)
and `three-habits.mp4` (93 s, synthesized voice). Files were put into the upload input from a localhost static server because the
browser pane cannot open the OS file picker; the app's own upload path ran unchanged.

| Step | Result |
|---|---|
| 1 Recipes | PASS. Created "Podcast shorts" v1 (30–60 s), edited to v2 (20–60 s, focus "funny moments"); history lists v2 and v1 with author and time (01) |
| 2 Brand kits | PASS. Created "Yellow bold" v1 (80 px, #FFE600) with the to-scale caption preview (02) |
| 3 Create with presets + estimate | PASS. Picker offers "Podcast shorts (v2)" and "Yellow bold (v1)"; estimate "Processing 0:45 uses 1 unit of 120 available" (03). Project page: Recipe Podcast shorts (v2), Brand kit Yellow bold (v1), Units "1 · reserved while processing", then "1 · charged" when Ready |
| 4 Snapshot gate | PASS. Second project (three-habits, 1:33 → 2 units) created on kit v1; kit then edited to v2 (#22DD66) while the project was transcribing. After Ready the project still shows "Yellow bold (v1)" and clip 1's composition has fill #FFE600 (from v1), not v2 |
| 5 Apply kit in the editor | PASS. "Apply a brand kit… → Yellow bold (v2)" saved revision 2 ("Caption style"), text colour now green (04 before, 05 after) |
| 6 Export | PASS. Export of revision 2 is listed on /app/exports with MP4/SRT/VTT links (08); a frame from the downloaded MP4 shows green burned captions (07) |
| 7 Settings: workspace | PASS. Viewer downloads switched off and saved; the page states the current policy in words (06a). Restored to on afterwards |
| 8 Settings: members | PASS. Added an existing throwaway account (M5 tenant B) as viewer; trying to leave as the only owner shows "A workspace needs at least one owner" (06b) |
| 9 Settings: usage | PASS. Available 117 = 120 starter − 1 − 2; reserved 0; used 3; grant with expiry date; history (06c) |
| 10 Phone width (375 px) | PASS. Settings, Brand kits and Exports have no horizontal scroll |

Defect found and fixed during the run: after saving only the viewer-download switch, the message still said "Reload to see the new name";
it now says that only when the name changed.

Not covered in the browser (single cookie jar), covered by API integration tests instead (`pnpm test:db`):
viewer sees exports without links when downloads are off; admin cannot touch owners; two workspaces with their own presets, members,
balances and exports do not see each other; 10 concurrent project creations against 3 units → exactly 3 succeed; settle/release/replay
write one ledger entry each; earliest-expiring grant is used first and expired grants stay attributable.
