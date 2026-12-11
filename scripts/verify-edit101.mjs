// Local-only EDIT-101 fixture/API verification. Never prints credentials or signed media URLs.
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';

const base = 'http://localhost:3000/api';
const dir = 'docs/evidence/edit-101';
mkdirSync(dir, { recursive: true });
async function session(role = 'owner') {
  const line = readFileSync('.data/seed-accounts.txt', 'utf8').split(/\r?\n/).find(s => s.startsWith(`${role}@a.`));
  assert(line, 'Seed A accounts are required (scripts/seed.mjs)');
  const [email, password] = line.split('\t');
  const login = await fetch(base + '/v1/auth/login', { method: 'POST', headers: { 'content-type': 'application/json', 'x-ulixes-csrf': '1' }, body: JSON.stringify({ email, password }) });
  const cookie = login.headers.get('set-cookie')?.split(';')[0];
  assert(cookie, `Seed login failed: ${login.status}`);
  let org;
  const call = async (method, path, body, expected) => {
    const r = await fetch(base + path, { method, headers: { cookie, 'x-ulixes-csrf': '1', ...(body ? { 'content-type': 'application/json' } : {}), ...(org ? { 'x-ulixes-org': org } : {}), 'idempotency-key': randomUUID() }, body: body ? JSON.stringify(body) : undefined });
    const data = await r.json();
    if (expected) { assert.equal(r.status, expected); return data; }
    assert(r.ok, `${method} ${path}: ${r.status} ${data.code ?? ''}`);
    return data;
  };
  org = (await call('GET', '/v1/me')).workspaces.find(w => w.name === 'Seed A').id;
  return call;
}
const call = await session();
const fixtureFile = `${dir}/fixture.json`;
if (process.argv.includes('--setup')) {
  assert(!existsSync(fixtureFile), 'Fixture already exists; use without --setup to check it');
  const data = readFileSync('.data/fixtures/three-habits.mp4');
  const up = await call('POST', '/v1/uploads', { filename: 'EDIT-101-synthetic-speech.mp4', mime_type: 'video/mp4', size_bytes: data.length });
  const { parts } = await call('POST', `/v1/uploads/${up.id}/parts`, { part_numbers: Array.from({ length: up.part_count }, (_, i) => i + 1) });
  for (const p of parts) { const r = await fetch(p.url, { method: 'PUT', headers: { 'content-type': 'application/octet-stream' }, body: data.subarray((p.n - 1) * up.part_size, Math.min(p.n * up.part_size, data.length)) }); assert(r.ok); }
  await call('POST', `/v1/uploads/${up.id}/complete`);
  writeFileSync(fixtureFile, JSON.stringify({ asset_id: up.asset_id, projects: [] }, null, 2));
}
const fixture = JSON.parse(readFileSync(fixtureFile, 'utf8'));
const reportFile = `${dir}/api-results.json`;
const report = existsSync(reportFile) ? JSON.parse(readFileSync(reportFile, 'utf8')) : [];
const asset = await call('GET', `/v1/assets/${fixture.asset_id}`);
console.log('Fixture asset:', asset.state);
if (asset.state !== 'READY') process.exit(0);
if (process.argv.includes('--projects')) {
  for (const aspect of ['9:16', '1:1', '16:9']) {
    if (fixture.projects.some(p => p.aspect === aspect)) continue;
    const p = await call('POST', '/v1/projects', { asset_id: fixture.asset_id, title: `EDIT-101 ${aspect} synthetic fixture`, recipe: { language: 'en', clip_min_s: 15, clip_max_s: 20, aspect, max_clips: 1 } });
    fixture.projects.push({ id: p.id, aspect });
    writeFileSync(fixtureFile, JSON.stringify(fixture, null, 2));
  }
}
for (const p of fixture.projects) {
  const project = await call('GET', `/v1/projects/${p.id}`);
  const clips = await call('GET', `/v1/projects/${p.id}/clips`);
  console.log(p.aspect, project.project?.state, project.project?.failure ?? '', project.jobs?.map(j => ({ type: j.type, state: j.state, error: j.error })), 'clips:', clips.items?.map(c => c.id));
  if (process.argv.includes('--edit') && clips.items?.length && !report.some(r => r.project_id === p.id)) {
    const id = clips.items[0].id;
    let clip = await call('GET', `/v1/clips/${id}`);
    const initial = clip.composition;
    const edit = async (type, payload) => {
      clip = await call('POST', `/v1/clips/${id}/operations`, { operation_id: `op-${randomUUID()}`, base_revision: clip.current_revision, type, payload });
      return clip;
    };
    const span = initial.spans[0];
    const ratio = initial.canvas.width / initial.canvas.height;
    const w = Math.min(clip.source.width, clip.source.height * ratio);
    const width = w / clip.source.width / 2, height = w / ratio / clip.source.height / 2;
    const keyframe = { source_time_us: span.source_start_us, x: (1-width)/2, y: (1-height)/2, width, height };
    await edit('crop.set_keyframe', { span_id: span.id, keyframe });
    const style = { ...initial.captions.style, font_size_px: 72, fill: '#FACC15', safe_margin_x_px: 120, safe_margin_y_px: 180 };
    await edit('caption.set_style', { style });
    const reloaded = await call('GET', `/v1/clips/${id}`);
    assert.deepEqual(reloaded.composition.captions.style, style);
    assert.deepEqual(reloaded.composition.crop_tracks.find(t => t.span_id === span.id).keyframes[0], keyframe);
    const editedRevision = clip.current_revision;
    const staleObserved = !!clip.preview?.stale || ['PENDING', 'RENDERING'].includes(clip.preview_state);
    const exp = await call('POST', `/v1/clips/${id}/exports`, { revision: editedRevision, captions: 'burn' });
    await edit('revision.undo', {});
    assert.deepEqual(clip.composition.captions.style, initial.captions.style);
    await edit('revision.undo', {});
    assert.deepEqual(clip.composition.crop_tracks, initial.crop_tracks);
    await edit('revision.redo', {});
    await edit('revision.redo', {});
    assert.deepEqual(clip.composition.captions.style, style);
    const viewer = await session('viewer');
    const view = await viewer('GET', `/v1/clips/${id}`);
    assert.equal(view.current_revision, clip.current_revision);
    await viewer('POST', `/v1/clips/${id}/operations`, { operation_id: `op-${randomUUID()}`, base_revision: clip.current_revision, type: 'caption.set_style', payload: { style } }, 403);
    await viewer('POST', `/v1/clips/${id}/exports`, { revision: clip.current_revision }, 403);
    report.push({ project_id: p.id, clip_id: id, aspect: p.aspect, edited_revision: editedRevision, final_revision: clip.current_revision, export_id: exp.id, crop_and_style_reload: true, undo_crop_and_style: true, redo_crop_and_style: true, viewer_read: true, viewer_edit_export_denied: true, stale_observed: staleObserved });
    writeFileSync(reportFile, JSON.stringify(report, null, 2));
    console.log('PASS saved/reloaded crop and style; undo/redo; viewer restrictions', p.aspect);
  }
}
if (process.argv.includes('--exports')) {
  for (const r of report) {
    const clip = await call('GET', `/v1/clips/${r.clip_id}`);
    const exp = await call('GET', `/v1/exports/${r.export_id}`);
    assert.equal(exp.revision, r.edited_revision);
    r.export_state = exp.state;
    r.preview_state = clip.preview_state;
    r.preview_current = clip.preview?.revision === clip.current_revision && !clip.preview?.stale;
    r.export_revision_pinned = true;
    if (exp.state === 'READY' && r.preview_current) {
      const mediaDir = 'tmp/edit101-api-media';
      mkdirSync(mediaDir, { recursive: true });
      for (const [name, url] of [['preview', clip.preview.url], ['final', exp.downloads.mp4.url]]) {
        const local = new URL(url, base);
        assert(['localhost', '127.0.0.1'].includes(local.hostname), 'Only local fixture media may be downloaded');
        const response = await fetch(local);
        assert(response.ok);
        writeFileSync(`${mediaDir}/${r.clip_id}-${name}.mp4`, Buffer.from(await response.arrayBuffer()));
      }
      writeFileSync(`${mediaDir}/${r.clip_id}.json`, JSON.stringify(clip.composition, null, 2));
      r.local_media_downloaded = true;
    }
    console.log(r.aspect, 'export', exp.state, 'preview', clip.preview_state, 'current', r.preview_current);
  }
  writeFileSync(reportFile, JSON.stringify(report, null, 2));
}
