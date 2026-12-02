from . import analyze, probe, render

HANDLERS = {
    "asset.probe": probe.handle,
    "project.analyze": analyze.handle,
    "clip.preview": render.handle_preview,
    "export.render": render.handle_export,
}
FINAL_FAILURE = {
    "asset.probe": probe.on_final_failure,
    "project.analyze": analyze.on_final_failure,
    "clip.preview": render.preview_final_failure,
    "export.render": render.export_final_failure,
}
