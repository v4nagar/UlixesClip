"""Render synthetic crop zoom/caption edits at preview and export resolutions; retain evidence."""
import json
import subprocess
from pathlib import Path

import numpy as np
import cv2
from ulixes_media import render, reframe
from ulixes_media.compose import DEFAULT_STYLE
from ulixes_media.config import Config

cfg = Config.from_env()
root = Path('tmp/edit101-render-matrix').resolve()
root.mkdir(parents=True, exist_ok=True)
evidence = Path('docs/evidence/edit-101')
evidence.mkdir(parents=True, exist_ok=True)
sources = {'portrait': (360, 640), 'square': (480, 480), 'landscape': (640, 360)}
canvases = {'portrait': (1080, 1920), 'square': (1080, 1080), 'landscape': (1920, 1080)}
results, tiles = [], []
for source_name, (sw, sh) in sources.items():
    source_path = root / f'{source_name}.mp4'
    subprocess.run([cfg.ffmpeg, '-v', 'error', '-y', '-f', 'lavfi', '-i', f'testsrc2=s={sw}x{sh}:r=30:d=1', '-vf', 'hue=s=0', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', str(source_path)], check=True)
    source = render.Source(source_path, sw, sh, False, 'synthetic')
    for canvas_name, (cw, ch) in canvases.items():
        bw, bh = reframe.crop_size(sw, sh, cw, ch)
        width, height = bw / 2, bh / 2
        composition = {
            'schema_version': 1, 'revision': 3, 'source_asset_id': 'fixture', 'transcript_version_id': 'fixture',
            'canvas': {'width': cw, 'height': ch, 'fps_num': 30, 'fps_den': 1},
            'spans': [{'id': 'span-1', 'source_start_us': 0, 'source_end_us': 1_000_000}],
            'crop_tracks': [{'span_id': 'span-1', 'mode': 'manual', 'keyframes': [{'source_time_us': 0, 'x': (1-width)/2, 'y': (1-height)/2, 'width': width, 'height': height}]}],
            'captions': {'enabled': True, 'overrides': {}, 'style': {**DEFAULT_STYLE, 'font_size_px': 72, 'fill': '#FACC15', 'safe_margin_x_px': 120, 'safe_margin_y_px': 180}},
            'audio': {'gain_db': 0}, 'overlays': [], 'expected_output_duration_us': 1_000_000,
        }
        words = [{'id': 'w000001', 'source_start_us': 0, 'source_end_us': 1_000_000, 'text_original': 'EDIT 101 captions', 'text_corrected': None}]
        frames, checks = {}, {}
        for preset in ['preview', 'final']:
            plan = render.compile_plan(composition, source, words, preset=preset)
            output = render.execute(cfg, plan, root / f'{source_name}-{canvas_name}-{preset}', lambda _: True)
            checks[preset] = render.verify(cfg, output, plan)
            raw = subprocess.run([cfg.ffmpeg, '-v', 'error', '-ss', '0.5', '-i', str(output), '-frames:v', '1', '-pix_fmt', 'rgb24', '-f', 'rawvideo', 'pipe:1'], check=True, capture_output=True).stdout
            frame = np.frombuffer(raw, np.uint8).reshape(plan.height, plan.width, 3)
            yellow = (frame[:,:,0].astype(int) - frame[:,:,2] > 80) & (frame[:,:,1].astype(int) - frame[:,:,2] > 60)
            ys, xs = np.nonzero(yellow)
            assert len(xs) > 100, 'Caption pixels missing'
            scale = plan.width / cw
            assert xs.min() >= 120 * scale - 4 and xs.max() <= (cw-120) * scale + 4
            assert ys.max() <= (ch-180) * scale + 4
            checks[preset]['caption_bbox'] = [int(xs.min()), int(ys.min()), int(xs.max()), int(ys.max())]
            frames[preset] = frame
        final_small = cv2.resize(frames['final'], (frames['preview'].shape[1], frames['preview'].shape[0]), interpolation=cv2.INTER_AREA)
        difference = float(np.abs(frames['preview'].astype(float) - final_small.astype(float)).mean())
        assert difference < 12, difference
        results.append({'source': source_name, 'canvas': canvas_name, 'zoom': 2, 'mean_pixel_difference_0_255': difference, 'checks': checks})
        tile = np.full((380, 360, 3), 34, dtype=np.uint8)
        im = frames['preview']
        ratio = 340 / max(im.shape[:2])
        im = cv2.resize(im, (round(im.shape[1]*ratio), round(im.shape[0]*ratio)))
        left = (360-im.shape[1])//2
        tile[30:30+im.shape[0], left:left+im.shape[1]] = im
        cv2.putText(tile, f'{source_name} -> {canvas_name}, zoom 2x', (10, 18), cv2.FONT_HERSHEY_SIMPLEX, 0.42, (255,255,255), 1)
        tiles.append(tile)
sheet = np.zeros((1140, 1080, 3), dtype=np.uint8)
for i, tile in enumerate(tiles):
    sheet[(i//3)*380:(i//3+1)*380, (i%3)*360:(i%3+1)*360] = tile
cv2.imwrite(str(evidence / 'render-matrix.png'), cv2.cvtColor(sheet, cv2.COLOR_RGB2BGR))
(evidence / 'render-matrix.json').write_text(json.dumps(results, indent=2))
print(f'PASS: {len(results)} source/canvas pairs, 18 verified renders, caption safe areas and preview/export frame comparison')
