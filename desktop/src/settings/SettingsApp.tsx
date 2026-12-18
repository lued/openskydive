import React, { useEffect, useRef, useState } from "react";
import { HoloPanel } from "./HoloPanel";
import { LocalAsrPanel } from "./LocalAsrPanel";
import { FlashDiagnostics } from "./FlashDiagnostics";
import {
  activeGateway, architectureFor, canShareControls, changeProfile, CONNECTION_PRESETS, connectionDraft,
  draftVoice, editConnection, localAsrError, settingsPatch, speechEndpoint, usesLocalAsr, type ConnectionDraft,
} from "../shared/connection";
import type { ClientSettings, GatewayTestResult, ProviderTestResult } from "../shared/types";
import { ApiFields, Destinations, GatewayFields, Toggle, VoiceFields, type Editor, type Protocols } from "./ConnectionForm";

const DEFAULT_HTTP = "http://127.0.0.1:9998";
const routes = ["step", "auto", "realtime", "local-realtime", "low-latency", "balanced", "high-accuracy"];

function WindowsControls({ saved, draft: d, update }: Editor) {
  const uia = saved.windows_uia;
  if (!uia) return null;
  if (uia.status === "unavailable") {
    return <p>Windows control interface unavailable. Install comtypes in the client Python environment and restart.</p>;
  }
  const supported = d.profile === null ? d.provider !== "mock"
    : d.profile === "step" || d.profile === "continuous" ||
      (d.profile === saved.gateway_profile && saved.connection?.mode === "step");
  return <>
    {typeof saved.share_controls === "boolean" && (canShareControls(d, saved) ? <>
      <Toggle label="Share control hints with action model" checked={d.shareControls}
        change={shareControls => update({ shareControls })} />
      <p>Each action request sends up to 48 foreground controls' type, name and center coordinates with the screenshot. Names may contain private information. Re-enable after switching connections.</p>
    </> : supported ? <p>Save the new connection first, then enable control hint sharing for it.</p>
      : <p>Control hint sharing supports Direct API, Step gateway and Continuous stream.</p>)}
    {(d.anchor || d.shareControls) && <p>{uia.status === "idle" ? "The next turn will read the foreground window controls." :
      `Last read ${uia.count} controls (${uia.status}).`}The full control tree and input values stay on this machine.</p>}
    {d.anchor && (d.profile === null || d.profile === "step" || d.profile === "continuous") &&
      (d.profile === "continuous" ? <p>Continuous stream uses mouse clicks. To click through controls, choose turn-based inference.</p>
      : d.policy === "guide" ? <p>Read-only guidance only annotates positions. To configure control clicks, choose an execution policy that allows actions.</p>
      : <>
        <Toggle label="Allow verified clicks through Windows controls" checked={d.nativeControls}
          change={nativeControls => update({ nativeControls })} />
        <p>Supports buttons, checkboxes and selectable options. Mouse position is still calibrated when off. Stops when a native operation result is uncertain.</p>
        <p>Editor focus is checked for single-input actions. Supported controls can verify newly inserted text locally. Turn off control assistance to disable this read.</p>
      </>)}
  </>;
}

function ExecutionFields({ saved, draft: d, update }: Editor) {
  const speechText = d.profile === "continuous" && ["stream", "gateway"].includes(draftVoice(d, saved));
  const shortcutLabel = architectureFor(d.profile) === "A" ? "L0 local shortcuts"
    : speechText ? "L0 local shortcuts · keyboard and final transcripts" : "L0 local shortcuts · keyboard only";
  return (
    <section>
      <h3>Observation & execution</h3>
      <label className="field">
        Execution policy
        <select value={d.policy} onChange={e => update({ policy: e.target.value as ClientSettings["policy"] })}>
          <option value="guide">Read-only guidance · annotate only</option>
          <option value="strict">Strict · more actions need confirmation</option>
          <option value="balanced">Balanced · sensitive actions need confirmation</option>
          <option value="permissive">Permissive · keep essential checks</option>
        </select>
      </label>
      <Toggle label="Vision only, use screen pixels only" checked={d.visionOnly} change={visionOnly => update({ visionOnly })} />
      {d.visionOnly ? <p>Vision only disables L0 shortcuts and control assistance. Turn off Vision only to configure them separately.</p> : <>
        <Toggle label="Use local control assistance for targeting and verification" checked={d.anchor} change={anchor => update({ anchor })} />
        <WindowsControls saved={saved} draft={d} update={update} />
        <Toggle label={shortcutLabel} checked={d.localFast} change={localFast => update({ localFast })} />
        <p>Saying "open browser" alone can use L0. Specifying a taskbar icon or asking to continue searching goes to the model. Shortcuts also pass safety checks.</p>
      </>}
      {d.profile === "continuous" && <>
        <Toggle label="Include the previous frame when planning" checked={d.previousFrame} change={previousFrame => update({ previousFrame })} />
        <p>Streaming continues when off; each step locates from the current frame only. Including the previous frame requires model support and may add latency.</p>
      </>}
      <Toggle label="Pause when the user moves the mouse" checked={d.takeover} change={takeover => update({ takeover })} />
      <Toggle label="Auto-annotate action positions" checked={d.overlay} change={overlay => update({ overlay })} />
      <details>
        <summary>Advanced settings</summary>
        <div className="stack">
          <label className="field">
            Max task steps
            <input type="number" min="1" max="200" value={d.maxSteps} onChange={e => update({ maxSteps: e.target.value })} />
          </label>
          <Toggle label="Stream-parse complete actions" checked={d.stream} change={stream => update({ stream })} />
          {(d.profile !== null || d.provider !== "codex") && <>
            <Toggle label="Allow extra model safety review" checked={d.monitor} change={monitor => update({ monitor })} />
            {d.monitor && <p>Sends task and action summaries only when a review model is configured. Local rules always apply.</p>}
          </>}
          <Toggle label="Protect foreground window focus" checked={d.focus} change={focus => update({ focus })} />
          {d.focus && <label className="field">
            Extra protected window keywords
            <input value={d.protectedWindows} placeholder="Comma-separated"
              onChange={e => update({ protectedWindows: e.target.value })} />
          </label>}
          <Toggle label="Record action trajectories and screenshots locally" checked={d.record} change={record => update({ record })} />
          {d.record && <p>Recordings may contain sensitive information; check saved content after the task.</p>}
        </div>
      </details>
    </section>
  );
}

type Notice = { ok: boolean; text: string };

function SettingsEditor({ http, initial, protocols }: { http: string; initial: ClientSettings; protocols: Protocols }) {
  const [saved, setSaved] = useState(initial);
  const [draft, setDraft] = useState(() => connectionDraft(initial));
  const previousA = useRef(architectureFor(draft.profile) === "B" ? null : draft.profile);
  const previousB = useRef(architectureFor(draft.profile) === "B" ? draft.profile : "continuous");
  const [busy, setBusy] = useState<"test" | "voice" | "save" | null>(null);
  const [test, setTest] = useState<Notice | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [models, setModels] = useState<string[]>([]);
  const [dirty, setDirty] = useState(false);
  const live = architectureFor(draft.profile) === "B";
  const direct = draft.profile === null;
  const legacy = !live && !direct && draft.profile !== "step";
  const voice = draftVoice(draft, saved);
  const [speechTest, setSpeechTest] = useState<Notice | null>(null);

  function clearTest() {
    setModels([]);
    setTest(null);
    setSpeechTest(null);
  }

  function update(fields: Partial<ConnectionDraft>) {
    if ("voice" in fields || "sttKey" in fields || "sttUrl" in fields) {
      setSpeechTest(null);
      if (live) setTest(null);
    }
    if ("provider" in fields || "baseUrl" in fields || "apiKey" in fields || "gateway" in fields || "live" in fields) {
      clearTest();
    }
    setDirty(true);
    setNotice(null);
    setDraft(d => editConnection(d, fields, saved));
  }

  function choose(profile: string | null) {
    if (draft.profile === profile) return;
    if (!live) previousA.current = draft.profile;
    else previousB.current = draft.profile;
    update(changeProfile(draft, profile));
  }

  function reset(s: ClientSettings) {
    setSaved(s);
    const next = connectionDraft(s);
    setDraft(next);
    if (architectureFor(next.profile) === "A") previousA.current = next.profile;
    else previousB.current = next.profile;
    setDirty(false);
    setNotice(null);
    clearTest();
  }

  const editor: Editor = { saved, draft, update };

  async function probeSpeech() {
    if (busy) return;
    const gw = activeGateway(draft);
    const independent = voice === "stream";
    if (!(independent ? draft.sttUrl : gw.url).trim()) {
      setSpeechTest({ ok: false, text: "Enter a service URL first." });
      return;
    }
    setBusy("voice");
    setSpeechTest(null);
    try {
      const destination = independent
        ? speechEndpoint(draft, saved)
        : { gateway_url: gw.url.trim(), gateway_token: gw.token.trim() || undefined };
      const res = await fetch(`${http}/api/audio/stream/test`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ voice_input: voice, ...destination }),
      });
      const result = await res.json();
      if (!res.ok || !result.ok) {
        throw new Error(result.reason ? localAsrError(result.reason) : result.error || "Streaming transcription unavailable.");
      }
      const temporary = usesLocalAsr(draft, saved) && !saved.local_asr?.enabled;
      setSpeechTest({ ok: true, text: `${result.backend} · ${temporary ? "Temporary test passed; save to keep it." : "Transcription test passed."} No audio sent.` });
    } catch (error) {
      setSpeechTest({ ok: false, text: error instanceof Error ? error.message : "Connection failed." });
    } finally {
      setBusy(null);
    }
  }

  async function probe() {
    if (busy || (direct && draft.provider === "codex")) return;
    const gw = activeGateway(draft);
    if (!(direct ? draft.baseUrl : gw.url).trim()) {
      setTest({ ok: false, text: "Enter a service URL first." });
      return;
    }
    setBusy("test");
    clearTest();
    try {
      const body = direct
        ? { provider: draft.provider, base_url: draft.baseUrl.trim(), api_key: draft.apiKey.trim() || undefined }
        : { gateway_url: gw.url.trim(), gateway_token: gw.token.trim() || undefined,
            gateway_profile: draft.profile, voice_input: voice };
      const res = await fetch(`${http}/api/${direct ? "provider" : "gateway"}/test`, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
      });
      const result = await res.json() as ProviderTestResult | GatewayTestResult;
      if (!res.ok || !result.ok) throw new Error(result.error || "Service unavailable; check the URL and key.");
      if ("modes" in result) {
        const required = live ? "realtime" : "step";
        if (!legacy && result.modes?.length && !result.modes.includes(required)) {
          throw new Error(`Gateway connected, but did not declare ${required} mode.`);
        }
        if (draft.profile === "continuous") {
          if (result.capabilities?.continuous !== "continuous.v1" || !result.capabilities.live_vision ||
              (voice === "native" && !result.capabilities.incremental_audio)) {
            throw new Error("Gateway did not confirm continuous frames or the selected audio capability. Check the service version and model.");
          }
          setTest({ ok: true, text: `Negotiated continuous frames${voice === "native" ? " and native voice" : ""} · ${result.latency_ms} ms. No frames or audio sent.` });
        } else {
          setTest({ ok: true, text: `Handshake OK · ${result.latency_ms} ms. Model capability must be verified separately.` });
        }
      } else {
        setModels(result.models || []);
        setTest({ ok: true, text: `Connected · ${result.latency_ms} ms · ${result.models?.length || 0} models` });
      }
    } catch (err) {
      setTest({ ok: false, text: err instanceof Error ? err.message : "Connection failed." });
    } finally {
      setBusy(null);
    }
  }

  async function save() {
    if (busy) return;
    setBusy("save");
    setNotice(null);
    try {
      const patch = settingsPatch(draft, saved);
      const res = await fetch(`${http}/api/settings`, {
        method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(patch),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Save failed.");
      reset(data);
      setNotice({ ok: true, text: data.persist_settings === false ? "Applied for this run only" : "Settings saved and applied" });
    } catch (err) {
      setNotice({ ok: false, text: err instanceof Error ? err.message : "Could not connect to the local service." });
    } finally {
      setBusy(null);
    }
  }

  return (
    <>
      <main className="content">
        <fieldset disabled={!!busy}>
          <div className="row section-title"><h2>Inference architecture</h2><span>Save to apply</span></div>
          <div className="architectures" role="group" aria-label="Inference architecture">
            <button type="button" aria-pressed={!live} onClick={() => { if (live) choose(previousA.current); }}>
              <span className="letter">A</span>
              <span><strong>Turn-based inference</strong><small>Text or voice commands, inspect each step</small></span>
              <i />
            </button>
            <button type="button" aria-pressed={live} onClick={() => { if (!live) choose(previousB.current); }}>
              <span className="letter">B</span>
              <span><strong>Continuous session <em>Experimental</em></strong><small>Continuous frames · native voice or transcription</small></span>
              <i />
            </button>
          </div>

          <div className="columns">
            <div className="stack">
              <section>
                <div className="row"><h3>{live ? "Session preset" : "Connection preset"}</h3>
                  {legacy && <span className="badge">Compatible · {draft.profile}</span>}
                </div>
                <div className="segments" role="group" aria-label="Connection preset">
                  {CONNECTION_PRESETS.filter(p => p.architecture === (live ? "B" : "A")).map(p =>
                    <button type="button" key={p.name} aria-pressed={p.profile === draft.profile || (legacy && p.profile === "step")}
                      onClick={() => choose(p.profile)}>{p.name}</button>)}
                </div>
                {direct ? <ApiFields {...editor} protocols={protocols} models={models} /> : <GatewayFields {...editor} />}
                {direct && draft.output === "flash" && saved.openai_json_format === "flash" &&
                  !saved.openai_tool_calling && !saved.gateway_url && !dirty &&
                  <FlashDiagnostics http={http} revision={saved.connection_revision} />}
                {!direct && !live && <details key={draft.profile} open={legacy}>
                  <summary>Gateway route · {draft.profile}</summary>
                  <label className="field">
                    Compatible with existing deployments
                    <select value={draft.profile || "auto"} onChange={e => choose(e.target.value)}>
                      {[...new Set([...routes, draft.profile || "auto"])].map(id =>
                        <option key={id} value={id}>{id === "step" ? "step (turn-based)" : id}</option>)}
                    </select>
                  </label>
                  {legacy && <p>Keeps legacy transport behavior. Choose Step gateway to switch to the standard A path.</p>}
                </details>}
                {(!direct || (draft.provider && !["mock", "codex"].includes(draft.provider))) && (
                  <div className="test">
                    <button type="button" className="btn" onClick={probe}>
                      {busy === "test" ? "Testing…" : direct ? "Test connection and fetch models" : "Test gateway connection"}
                    </button>
                    {test && <p role="status" className={test.ok ? "ok" : "error"}>{test.text}</p>}
                  </div>
                )}
              </section>
              <section>
                <h3>{draft.profile === "native-realtime" ? "Native voice" : "Input & speech"}</h3>
                <VoiceFields {...editor} />
                {usesLocalAsr(draft, saved) && <LocalAsrPanel key={saved.connection_revision}
                  http={http} saved={saved} onDownload={() => setSpeechTest(null)} />}
                {(voice === "stream" || voice === "gateway") &&
                  <div className="test">
                    <button type="button" className="btn" onClick={probeSpeech}>
                      {busy === "voice" ? "Testing…" : "Test streaming transcription"}
                    </button>
                    {speechTest && <p role="status" className={speechTest.ok ? "ok" : "error"}>{speechTest.text}</p>}
                  </div>}
              </section>
            </div>
            <div className="stack">
              <Destinations {...editor} />
              {saved.holo_supported && !(direct && draft.provider === "codex") &&
                <HoloPanel key={saved.connection_revision} http={http} dirty={dirty} {...editor} />}
              <ExecutionFields {...editor} />
              <div className="key-hint"><kbd>Ctrl</kbd> + <kbd>Shift</kbd> + <kbd>X</kbd> Emergency stop</div>
            </div>
          </div>
        </fieldset>
      </main>
      <footer>
        <span role="status" className={notice ? (notice.ok ? "ok" : "error") : ""}>
          {notice?.text || (dirty ? "Unsaved changes" : saved.persist_settings === false ? "This run only" : "Keys are stored in the local config")}
        </span>
        {dirty && <button className="btn subtle" type="button" disabled={!!busy} onClick={() => reset(saved)}>Discard changes</button>}
        <button className="btn primary" type="button" onClick={save} disabled={!!busy}>
          {busy === "save" ? "Saving…" : "Save and apply"}
        </button>
      </footer>
    </>
  );
}

export function SettingsApp() {
  const [shared, setShared] = useState(false);
  const [initial, setInitial] = useState<{ http: string; settings: ClientSettings; protocols: Protocols } | null>(null);
  const [error, setError] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    async function load() {
      try {
        const cfg = await window.skydiveShell?.getConfig();
        if (!signal.aborted) setShared(Boolean(cfg?.shareSettings));
        const http = (cfg?.daemonHttp || DEFAULT_HTTP).replace(/\/$/, "");
        const [settings, protocols] = await Promise.all(["settings", "providers"].map(async resource => {
          const res = await fetch(`${http}/api/${resource}`, { signal });
          if (!res.ok) throw new Error(res.statusText);
          return res.json();
        }));
        if (!signal.aborted) setInitial({ http, settings, protocols });
      } catch {
        if (!signal.aborted) setError(true);
      }
    }
    void load();
    return () => controller.abort();
  }, [attempt]);

  return (
    <div className="settings-shell">
      <header>
        <span className="orb" /><strong>OpenSkydive</strong><span>Settings</span>
        {shared && <span title="Remote control and screen capture can see this window's settings">Visible when shared</span>}
        {window.skydiveShell && <button type="button" className="link" onClick={() => window.skydiveShell?.openInspector()}>Web console ↗</button>}
        <div className="window-controls">
          <button type="button" title="Minimize" onClick={() => window.skydiveShell?.minimizeSettings()}>—</button>
          <button type="button" title="Close settings window" onClick={() => window.skydiveShell?.closeSettings()}>✕</button>
        </div>
      </header>
      {initial ? <SettingsEditor http={initial.http} initial={initial.settings} protocols={initial.protocols} /> :
        <main className="loading">{error ? <>
          <p>Could not read local config. Check the client service.</p>
          <button className="btn" type="button" onClick={() => { setError(false); setAttempt(n => n + 1); }}>Reload</button>
        </> : "Reading settings…"}</main>}
    </div>
  );
}
