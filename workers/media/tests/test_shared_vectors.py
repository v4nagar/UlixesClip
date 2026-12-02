import json

import pytest

from ulixes_media.contracts import fixtures_dir, merge_patch, schema_issues
from ulixes_media.timeline import (
    TimelineError,
    duration_us,
    frame_index,
    frame_start_us,
    output_to_source,
    remap_interval,
    source_to_outputs,
    validate_composition,
)


def read(p):
    return json.loads((fixtures_dir() / p).read_text("utf8"))


VECTORS = read("timing-vectors.json")
CASES = read("compositions/cases.json")


def spans(pairs):
    return [{"source_start_us": a, "source_end_us": b} for a, b in pairs]


@pytest.mark.parametrize("case", VECTORS["cases"], ids=lambda c: c["name"])
def test_timing_vectors(case):
    s = spans(case["spans"])
    assert duration_us(s) == case["duration_us"]
    for t, want in case["source_to_outputs"]:
        assert source_to_outputs(t, s) == want, t
    for t, want in case["output_to_source"]:
        assert output_to_source(t, s) == want, t
    for (a, b), want in case["remap_interval"]:
        assert remap_interval(a, b, s) == [tuple(x) for x in want], (a, b)


def test_invalid_spans_and_intervals():
    for bad in VECTORS["invalid_spans"]:
        with pytest.raises(TimelineError):
            duration_us(spans(bad))
    for a, b in VECTORS["invalid_intervals"]:
        with pytest.raises(TimelineError):
            remap_interval(a, b, spans([[0, 10]]))
    with pytest.raises(TimelineError):
        source_to_outputs(1.5, spans([[0, 10]]))


@pytest.mark.parametrize("f", VECTORS["frame_rounding"]["cases"], ids=lambda f: f"{f['fps_num']}/{f['fps_den']}@{f['time_us']}")
def test_frame_math(f):
    assert frame_index(f["time_us"], f["fps_num"], f["fps_den"]) == f["frame"]
    assert frame_start_us(f["frame"], f["fps_num"], f["fps_den"]) == f["frame_start_us"]


@pytest.mark.parametrize("case", CASES["cases"], ids=lambda c: c["name"])
def test_composition_cases(case):
    doc = merge_patch(read(f"compositions/{case['base']}.json"), case["merge_patch"])
    issues = validate_composition(doc, CASES["asset_duration_us"])
    assert (not issues) == case["valid"], issues
    if not case["valid"]:
        expected = "schema" if case["layer"] == "schema" else case["error_code"]
        assert expected in [i["code"] for i in issues], issues


def test_edit_operation_schema_cross_ref():
    kf = {"source_time_us": 0, "x": 0, "y": 0, "width": 0.5, "height": 1}
    op = {"operation_id": "op-00000001", "base_revision": 1, "type": "crop.set_keyframe", "payload": {"span_id": "s", "keyframe": kf}}
    assert schema_issues("edit-operation", op) == []
    op["payload"]["keyframe"] = {**kf, "width": 2}
    assert schema_issues("edit-operation", op) != []
