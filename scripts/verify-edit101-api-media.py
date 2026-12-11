"""Check actual local worker outputs downloaded by verify-edit101.mjs --exports."""
import json
import subprocess
from pathlib import Path
import cv2
import numpy as np
from ulixes_media import render
from ulixes_media.config import Config

cfg = Config.from_env()
evidence = Path('docs/evidence/edit-101')
root = Path('tmp/edit101-api-media')
rows = json.loads((evidence / 'api-results.json').read_text())
results = []
sheet = np.full((650, 1080, 3), 34, dtype=np.uint8)
for i, row in enumerate(rows):
    clip = row['clip_id']
    composition = json.loads((root / f'{clip}.json').read_text())
    checks, frames = {}, {}
    for preset in ['preview', 'final']:
        path = root / f'{clip}-{preset}.mp4'
        # Verification depends on canvas, frame count and duration, not caption text or source path.
        plan = render.compile_plan(composition, render.Source(path, 640, 360, True, 'fixture'), [], preset=preset)
        checks[preset] = render.verify(cfg, path, plan)
        raw = subprocess.run([cfg.ffmpeg, '-v', 'error', '-ss', '0.5', '-i', str(path), '-frames:v', '1', '-pix_fmt', 'rgb24', '-f', 'rawvideo', 'pipe:1'], check=True, capture_output=True).stdout
        frames[preset] = np.frombuffer(raw, np.uint8).reshape(plan.height, plan.width, 3)
    preview = frames['preview']
    small = cv2.resize(frames['final'], (preview.shape[1], preview.shape[0]), interpolation=cv2.INTER_AREA)
    difference = float(np.abs(preview.astype(float) - small.astype(float)).mean())
    assert difference < 12, difference
    checks['mean_pixel_difference_0_255'] = difference
    results.append({'clip_id': clip, 'aspect': row['aspect'], 'export_revision': row['edited_revision'], 'preview_revision': row['final_revision'], 'checks': checks})
    for j, frame in enumerate([preview, small]):
        scale = min(330/frame.shape[1], 285/frame.shape[0])
        thumb = cv2.resize(frame, (round(frame.shape[1]*scale), round(frame.shape[0]*scale)))
        left = i*360+(360-thumb.shape[1])//2
        top = 30+j*320
        sheet[top:top+thumb.shape[0], left:left+thumb.shape[1]] = thumb
        cv2.putText(sheet, f"{row['aspect']} {'preview r7' if j == 0 else 'export r3'}", (i*360+12, top-8), cv2.FONT_HERSHEY_SIMPLEX, 0.5, (255,255,255), 1)
cv2.imwrite(str(evidence / 'api-render-comparison.png'), cv2.cvtColor(sheet, cv2.COLOR_RGB2BGR))
(evidence / 'api-render-comparison.json').write_text(json.dumps(results, indent=2))
print('PASS: three actual API preview/export pairs fully decoded, dimensions/durations verified, frames compared')
