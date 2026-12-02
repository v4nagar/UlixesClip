from . import analyze, probe

HANDLERS = {"asset.probe": probe.handle, "project.analyze": analyze.handle}
FINAL_FAILURE = {"asset.probe": probe.on_final_failure, "project.analyze": analyze.on_final_failure}
