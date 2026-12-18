import { useState } from "react";
import { holoFailure, holoLabels, holoReasons, holoStages, useHoloWorker } from "../shared/holo";
import { Toggle, type Editor } from "./ConnectionForm";

type Command = "load" | "restart" | "unload";

function HoloStatus({ http, revision, dirty, manual }: { http: string; revision?: number; dirty: boolean; manual: boolean }) {
  const [command, setCommand] = useState<Command | null>(null);
  const [worker, setWorker] = useHoloWorker(http, !!command);
  const [error, setError] = useState("");

  async function run(action: Command) {
    setCommand(action);
    setError("");
    try {
      const response = await fetch(http + "/api/holo", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action, connection_revision: revision }),
      });
      if (!response.ok) throw new Error(response.status === 409 ? "Stop the task and reopen Settings." : "Operation failed; check the local service.");
      setWorker(await response.json());
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not connect to the local service.");
    } finally {
      setCommand(null);
    }
  }

  if (!worker) return <p>Connecting to the local locator service…</p>;
  if (worker.connection_revision !== revision) return <p>Connection changed; reopen Settings.</p>;
  const state = worker.state;
  const note = manual && worker.reason === "idle" ? "Released after idle. Click Load to keep using it." :
    state === "failed" ? holoFailure(worker) : holoStages[worker.stage || ""] || holoReasons[worker.reason || ""];
  const stopped = state === "unloaded" || state === "failed";
  return (
    <div className="holo-status">
      <div className="row">
        <strong className={state === "ready" ? "ok" : state === "failed" ? "error" : ""} role="status">
          {holoLabels[state]}{worker.precision && " · " + worker.precision.toUpperCase()}
        </strong>
        {worker.load_ms != null && <small>Loaded {(worker.load_ms / 1000).toFixed(1)} s</small>}
        {worker.last_ms != null && <small>Last {worker.last_ms} ms</small>}
      </div>
      {note && <p>{note}</p>}
      {worker.recovery_attempted && <small>{state === "ready" || state === "busy" ? "Recovered after exiting unexpectedly." :
        state === "failed" ? "Still failing after automatic restart; retries stopped." : "Attempting to recover the process."}</small>}
      {(state === "ready" || state === "busy") && worker.completed != null &&
        <small>{worker.completed ? `This process completed ${worker.completed} locator runs and returned ${worker.points || 0} candidates.` :
          "Model loaded; no locator runs yet. Keyboard actions and bound controls do not need Holo."}</small>}
      {state === "loading" && <progress aria-label="Load Holo" />}
      {worker.allocated_mib != null && worker.total_mib != null && <>
        <progress aria-label="Model VRAM usage" max={worker.total_mib} value={worker.allocated_mib} />
        <small>Model allocated {worker.allocated_mib} MiB · reserved {worker.reserved_mib} MiB · GPU total {worker.total_mib} MiB</small>
      </>}
      {dirty ? <p>Save or discard changes before managing the process.</p> : worker.active ? <p>Stop the task before managing the process.</p> :
        state !== "disabled" && state !== "unloading" && (
          <div className="test">
            <button type="button" className="btn" disabled={!!command} onClick={() => run(stopped ? "load" : "restart")}>
              {stopped ? "Load" : "Restart"}
            </button>
            {!stopped && <button type="button" className="btn subtle" disabled={!!command} onClick={() => run("unload")}>
              {state === "loading" ? "Stop loading" : "Unload and free VRAM"}
            </button>}
          </div>
        )}
      {error && <p className="error" role="alert">{error}</p>}
    </div>
  );
}

export function HoloPanel({ saved, draft: d, update, http, dirty }: Editor & { http: string; dirty: boolean }) {
  const local = saved.grounder_base_url?.replace(/\/+$/, "") === "local://holo";
  return (
    <section>
      <div className="row">
        <h3>Local refinement</h3>
        <Toggle label="Holo" checked={d.holoEnabled} change={holoEnabled => update({ holoEnabled })} />
      </div>
      {d.holoEnabled && <>
        {local && saved.grounder_model && <HoloStatus http={http} revision={saved.connection_revision} dirty={dirty}
          manual={saved.holo_load === "manual"} />}
        <p>Runs in a separate process. While not ready, the main model and enabled local checks continue.{d.output === "flash" && d.profile === null &&
          "Flash desktop calls Holo only when the model requests refinement."}</p>
        {!local && saved.grounder_base_url && <p className="error">Saving will replace the existing locator service and clear its key.</p>}
        <details open={!local}>
          <summary>Model & VRAM · {d.holoPrecision !== "auto" ? d.holoPrecision.toUpperCase() :
            saved.holo_precision !== "auto" ? "Use startup environment" : saved.holo_nf4 ? "NF4" : "BF16"}</summary>
          <div className="stack">
            <label className="field">
              Local model directory
              <input spellCheck={false} value={d.holoPath} onChange={e => update({ holoPath: e.target.value })}
                placeholder="Directory containing config.json" />
            </label>
            <label className="field">
              Weight precision
              <select value={d.holoPrecision} onChange={e => update({ holoPrecision: e.target.value as typeof d.holoPrecision })}>
                <option value="auto">Use startup environment</option>
                <option value="nf4">NF4 · 4 bit</option>
                <option value="bf16">BF16 · 16 bit</option>
              </select>
              <small>NF4 requires separate merged weights and bitsandbytes.</small>
            </label>
            <label className="field">
              Load mode
              <select value={d.holoLoad} onChange={e => update({ holoLoad: e.target.value as typeof d.holoLoad })}>
                <option value="auto">Auto · NF4 at startup, BF16 on demand</option>
                <option value="startup">Load in background at client startup</option>
                <option value="on_demand">Load in background when locating is needed</option>
                <option value="manual">Manual load only</option>
              </select>
            </label>
            <label className="field">
              Free VRAM after idle (minutes)
              <input type="number" min="0" max="1440" step="1" value={d.holoIdle}
                onChange={e => update({ holoIdle: e.target.value })} />
              <small>Set 0 to keep it resident. Manual unload pauses auto-loading for this run.</small>
            </label>
            <Toggle label="Crop around candidate position" checked={d.holoZoom} change={holoZoom => update({ holoZoom })} />
          </div>
        </details>
      </>}
    </section>
  );
}
