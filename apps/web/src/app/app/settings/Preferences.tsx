import { useState } from "react";
import { useSession } from "@/lib/session";
import { readPreferences, savePreferences, defaults, type Preferences } from "@/lib/preferences";
import { usePresetList } from "@/lib/presets";

export function PreferencesTab() {
  const { me, org } = useSession();
  const scope = me.user.id + ":" + org.id;
  const recipes = usePresetList("/v1/recipes"),
    kits = usePresetList("/v1/brand-kits");
  const [value, setValue] = useState(() => readPreferences(scope));
  const [status, setStatus] = useState("");
  function patch(v: Partial<Preferences>) {
    setStatus("");
    setValue({ ...value, ...v });
  }
  return (
    <form
      className="card stack"
      onSubmit={(e) => {
        e.preventDefault();
        try {
          savePreferences(scope, value);
          setStatus("Preferences saved on this device.");
        } catch {
          setStatus("Could not save preferences. Check browser storage.");
        }
      }}
    >
      <h2>Personal defaults</h2>
      <p className="sub">
        These choices apply to your account in {org.name} on this browser. Existing timelines and projects keep their
        settings.
      </p>
      <h3>New projects</h3>
      <div className="grid2">
        {(["params", "style"] as const).map((k) => {
          const items = k === "params" ? recipes : kits;
          return (
            <label key={k}>
              {k === "params" ? "Default recipe" : "Default brand kit"}
              <select disabled={!items} value={value[k]} onChange={(e) => patch({ [k]: e.target.value })}>
                <option value="">{k === "params" ? "Custom settings" : "Standard captions"}</option>
                {value[k] && items && !items.some((p) => p.series_id === value[k]) && (
                  <option value={value[k]}>Unavailable · using standard settings</option>
                )}
                {items?.map((p) => (
                  <option key={p.id} value={p.series_id}>
                    {p.name} · v{p.version}
                  </option>
                ))}
              </select>
            </label>
          );
        })}
      </div>
      <small className="sub">
        New projects use the latest active version. You can override either choice before creating a project.
      </small>
      <h3>Studio</h3>
      <div className="grid2">
        <label>
          New timeline aspect ratio
          <select value={value.ratio} onChange={(e) => patch({ ratio: e.target.value as Preferences["ratio"] })}>
            {["9:16", "1:1", "16:9", "4:5"].map((v) => (
              <option key={v}>{v}</option>
            ))}
          </select>
        </label>
        <label>
          Export resolution
          <select
            value={value.resolution}
            onChange={(e) => patch({ resolution: +e.target.value as Preferences["resolution"] })}
          >
            {[720, 1080, 1440, 2160].map((n) => (
              <option key={n} value={n}>
                {n}p
              </option>
            ))}
          </select>
        </label>
      </div>
      <label className="row">
        <input type="checkbox" checked={value.snapping} onChange={(e) => patch({ snapping: e.target.checked })} /> Snap
        layers to cuts and markers
      </label>
      <div className="row">
        <button className="btn primary">Save preferences</button>
        <button type="button" className="btn" onClick={() => patch(defaults)}>
          Reset to defaults
        </button>
        <span role="status" className="sub">
          {status}
        </span>
      </div>
    </form>
  );
}
