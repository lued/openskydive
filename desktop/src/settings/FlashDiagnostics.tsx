import { useEffect, useState } from "react";

type Turn = {
  step: number; turn_ms: number; view: string; model_frame?: [number, number]; reported_model?: string;
  thinking?: "off" | "low"; requests?: number; action?: string; safety?: string; rejection?: string;
  targeting?: string; binding?: string; visible_controls?: number; hints_timeout?: boolean;
  refine_requested?: boolean; refinement?: string; holo_state?: string; effect?: string; receipt_ok?: boolean;
  input_attempted: boolean; outcome: string;
  capture_ms?: number; uia_ms?: number; encode_ms?: number; hints_ms?: number; model_ms?: number;
  first_content_ms?: number; refinement_ms?: number; safety_ms?: number; confirmation_ms?: number;
  execute_ms?: number; settle_ms?: number;
};

const views: Record<string, string> = { screen: "Full screen", window: "Window", region: "Region" };
const effects: Record<string, string> = {
  toggled: "Switch change verified", selected: "Selection verified", changed: "Screen changed",
  unchanged: "No screen change detected", unknown: "Effect not yet verified",
  control_unchanged: "Target control state unchanged",
};

function outcome(t: Turn) {
  if (t.input_attempted && !t.receipt_ok) return "Input result uncertain";
  if (t.rejection) return "Blocked · " + t.rejection;
  if (t.safety === "block") return "Blocked by safety check";
  if (t.effect) return effects[t.effect];
  if (t.input_attempted) return "Input sent";
  return t.outcome === "done" ? "Turn finished" : "No input sent";
}

function timing(t: Turn) {
  const items: [string, number | undefined][] = [
    ["Capture", t.capture_ms], ["Controls", t.uia_ms], ["Encode", t.encode_ms], ["Hints", t.hints_ms],
    ["Model", t.model_ms], ["First content", t.first_content_ms], ["Refine", t.refinement_ms],
    ["Safety", t.safety_ms], ["Await confirmation", t.confirmation_ms], ["Execute", t.execute_ms], ["Observe result", t.settle_ms],
  ];
  return items.flatMap(([name, ms]) => ms == null ? [] : [name + " " + Math.round(ms)]).join(" · ");
}

/** Read only when opened. The daemon retains the last eight summaries for this task. */
export function FlashDiagnostics({ http, revision }: { http: string; revision?: number }) {
  const [open, setOpen] = useState(false);
  const [turns, setTurns] = useState<Turn[]>([]);
  const [error, setError] = useState("");
  const [refresh, setRefresh] = useState(0);
  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    const reload = () => setRefresh(n => n + 1);
    window.addEventListener("focus", reload);
    async function load() {
      try {
        const res = await fetch(http + "/api/status", { signal: controller.signal, cache: "no-store" });
        if (!res.ok) throw new Error();
        const data = await res.json();
        if (controller.signal.aborted) return;
        setError(data.settings.connection_revision === revision ? "" : "Connection changed; reopen Settings.");
        setTurns(data.status.flash_turns || []);
      } catch {
        if (!controller.signal.aborted) setError("Could not read local diagnostics.");
      }
    }
    void load();
    return () => { controller.abort(); window.removeEventListener("focus", reload); };
  }, [http, revision, open, refresh]);

  return (
    <details onToggle={e => setOpen(e.currentTarget.open)}>
      <summary>Recent Flash requests · local diagnostics</summary>
      <div className="stack flash-log">
        <div className="row">
          <small>Latest task, up to 8 turns. Times in ms; some steps run in parallel.</small>
          <button type="button" className="btn subtle" onClick={() => setRefresh(n => n + 1)}>Refresh</button>
        </div>
        {error ? <p className="error">{error}</p> : !turns.length ? <p>No Flash requests yet. Local shortcuts do not call the model.</p> :
          turns.slice().reverse().map((t, i) => (
            <div className="flash-step" key={i}>
              <div className="row">
                <strong>Step {t.step} · {t.action || "No action"}</strong>
                <span>{Math.round(t.turn_ms)} ms</span>
              </div>
              <p>{outcome(t)}</p>
              <small>{[views[t.view], t.model_frame?.join(" × "), t.thinking === "low" ? "Light thinking" : "Thinking off",
                t.hints_timeout ? "Hints timed out" : t.visible_controls ? t.visible_controls + " controls" : "",
                t.binding === "number" ? "Numbered target" : t.binding === "control" ? "Local control match" : t.targeting === "point" ? "Visual coordinates" : "",
                t.refine_requested && (t.binding ? "Refinement skipped" : t.refinement === "unchanged" ? "Kept original coordinates" : t.refinement && "Refined"),
                t.holo_state && "Holo " + t.holo_state].filter(Boolean).join(" · ")}</small>
              <small>{timing(t)}</small>
              {t.reported_model && <small>Server returned {t.reported_model} · {t.requests} requests</small>}
            </div>
          ))}
      </div>
    </details>
  );
}
