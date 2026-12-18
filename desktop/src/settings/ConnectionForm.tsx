import React from "react";
import {
  activeGateway, architectureFor, canShareControls, draftVoice, isFlashEndpoint, LOCAL_ASR, LOCAL_CONTINUOUS, LOCAL_GATEWAY,
  savedSpeechKey, supportsSharedStt, usesLocalAsr, voiceChoices,
  type ConnectionDraft,
} from "../shared/connection";
import type { ClientSettings, VoiceInput, VoiceRoute } from "../shared/types";

export type Protocols = Record<string, { label: string; base_url: string; model: string }>;
export type Editor = {
  saved: ClientSettings;
  draft: ConnectionDraft;
  update: (changes: Partial<ConnectionDraft>) => void;
};

const endpoints = [
  { name: "OpenAI", url: "https://api.openai.com/v1", model: "gpt-4.1" },
  { name: "OpenRouter", url: "https://openrouter.ai/api/v1", model: "openai/gpt-4.1" },
  { name: "Alibaba Cloud Bailian", url: "https://dashscope.aliyuncs.com/compatible-mode/v1", model: "qwen-vl-max" },
  { name: "Gemini-compatible", url: "https://generativelanguage.googleapis.com/v1beta/openai", model: "gemini-2.5-flash" },
  { name: "Local Ollama", url: "http://127.0.0.1:11434/v1", model: "qwen2.5vl:7b" },
];

const voiceLabels: Record<VoiceRoute, string> = {
  off: "Keyboard only",
  shared: "Transcription endpoint on the vision API",
  whisper: "Independent Whisper-compatible service",
  stream: "Independent streaming ASR · OpenSkydive",
  gateway: "Gateway ASR",
  clip: "Whole clip to Omni (experimental)",
  native: "Native audio",
  unavailable: "Choose a voice input again",
};

export function Toggle({ label, checked, change }: {
  label: string; checked: boolean; change: (value: boolean) => void;
}) {
  return (
    <label className="toggle">
      <input type="checkbox" checked={checked} onChange={e => change(e.target.checked)} />
      <span>{label}</span>
    </label>
  );
}

function Secret({ label, value, saved, change }: {
  label: string; value: string; saved: boolean; change: (value: string) => void;
}) {
  return (
    <label className="field">
      <span>{label}{saved && <small>Saved</small>}</span>
      <input type="password" autoComplete="new-password" value={value} onChange={e => change(e.target.value)}
        placeholder={saved ? "Leave blank to keep the saved key" : "Leave blank if no key is required"} />
    </label>
  );
}

export function ApiFields({ saved, draft: d, update, protocols, models }: Editor & {
  protocols: Protocols; models: string[];
}) {
  const select = (provider: string, endpoint?: typeof endpoints[number]) => {
    const prior = provider === saved.provider ? saved : undefined;
    const spec = protocols[provider];
    update({
      provider, apiKey: "",
      baseUrl: endpoint?.url || prior?.effective_base_url || spec?.base_url || "",
      model: provider === "codex" ? prior?.model || "" : endpoint?.model || prior?.effective_model || spec?.model || "",
      codexFast: provider === "codex" && prior?.codex_fast === true,
      voice: !supportsSharedStt(provider) && d.voice === "shared" ? "off" : d.voice,
      tier: prior && !endpoint ? prior.tier_mode || "auto" : "L3",
    });
  };
  const same = d.provider === saved.provider && d.baseUrl.trim().replace(/\/+$/, "") === saved.effective_base_url;
  return (
    <>
      <label className="field">
        API protocol
        <select value={d.provider} onChange={e => select(e.target.value)}>
          {saved.gateway_url && <option value="">Restore previous direct settings</option>}
          {Object.entries(protocols).map(([id, p]) => <option key={id} value={id}>{p.label}</option>)}
        </select>
      </label>
      {!d.provider ? <p>Gateway mode hides the previous direct URL. Choose an API protocol to configure it here again.</p>
        : d.provider === "codex" ? <>
          <p>Experimental. Uses the signed-in Codex CLI account; screenshots and instructions are sent to OpenAI. Check sign-in with codex login status.</p>
          <label className="field">
            Model ID (optional)
            <input value={d.model} spellCheck={false} onChange={e => update({ model: e.target.value })}
              placeholder={d.codexFast ? "gpt-6.3-astra" : "Use Codex default model"} />
          </label>
          <Toggle label="Request Fast priority service" checked={d.codexFast} change={codexFast => update({ codexFast })} />
          <p>Fast may increase usage. Requests stop if the account or model does not support it. Choose a separate transcription service for voice.</p>
        </> : d.provider === "mock" ? <p>Runs the scripted demo on the virtual desktop only; no key required.</p> : <>
          {d.provider === "openai" && <div className="shortcuts">
            {endpoints.map(item => <button key={item.name} type="button" onClick={() => select("openai", item)}>
              {item.name}
            </button>)}
          </div>}
          <label className="field">
            API URL
            <input type="text" spellCheck={false} value={d.baseUrl} placeholder={protocols[d.provider]?.base_url}
              onChange={e => update({ baseUrl: e.target.value, apiKey: "", tier: "L3" })} />
          </label>
          <div className="fields">
            <label className="field">
              Vision model
              <input list="model-list" value={d.model} onChange={e => update({ model: e.target.value })} placeholder="Model ID that accepts screenshot input" />
              <datalist id="model-list">{models.map(model => <option key={model} value={model} />)}</datalist>
            </label>
            <Secret label="API Key" value={d.apiKey} saved={same && saved.has_api_key} change={apiKey => update({ apiKey })} />
          </div>
          {isFlashEndpoint(d) && d.output !== "flash" && <div className="shortcuts">
            <button type="button" onClick={() => update({ model: "deepseek-flash", output: "flash" })}>
              {d.model.trim() === "deepseek-flash" ? "Enable Flash desktop (experimental)" : "Switch to deepseek-flash · desktop use (experimental)"}
            </button>
          </div>}
          {["openai", "deepseek"].includes(d.provider) && <label className="field">
            Action output
            <select value={d.output} onChange={e => update({ output: e.target.value })}>
              <option value="tools">Prefer tool calls · normalized 0–1000</option>
              <option value="normalized">JSON · normalized 0–1000</option>
              {isFlashEndpoint(d) && d.model.trim() === "deepseek-flash" &&
                <option value="flash">Flash desktop · experimental</option>}
              <option value="pixel">JSON · screenshot pixels</option>
              <option value="norm1000">JSON Schema · normalized 0–999</option>
            </select>
            {d.output === "tools" && isFlashEndpoint(d) && d.model.trim() === "deepseek-flash" &&
              <small>Currently using standard tool calls. Choose "Flash desktop" to enable on-demand cropping and selective refinement.</small>}
            {d.output === "norm1000" && <small>One action per turn. Requires JSON Schema support; stops on failure.</small>}
            {d.output === "normalized" && <small>One action per turn. Needs a vision model that supports JSON Object; usable with DeepSeek Flash.</small>}
          </label>}
          {d.output === "flash" && isFlashEndpoint(d) && <label className="field">
            Flash thinking
            <select value={d.flashThinking} onChange={e => update({ flashThinking: e.target.value as ConnectionDraft["flashThinking"] })}>
              <option value="auto">Auto · light thinking for hard tasks or unusual results</option>
              <option value="off">Off · favor response speed</option>
              <option value="low">Light thinking per step</option>
            </select>
            <small>Direct to the vision API above only; one action per request. Choose full screen, window or region per task. Thinking may add time and cost.</small>
            {!d.visionOnly && saved.windows_uia && <small>To use control numbers, save the connection first, then enable control assistance and control hint sharing.</small>}
          </label>}
          {["openai", "deepseek"].includes(d.provider) && !["pixel", "flash"].includes(d.output) && <>
            <Toggle label="High-res single-point annotation" checked={d.hdPoints} change={hdPoints => update({ hdPoints })} />
            <small>Real desktop single-target annotations only. Sends the current screenshot up to 1920 px wide to the vision API above; may add time and cost.</small>
          </>}
          {saved.l2_base_url && d.output !== "flash" && <label className="field">
            Existing tiered configuration
            <select value={d.tier} onChange={e => update({ tier: e.target.value })}>
              <option value="L3">Use only the vision API above</option>
              <option value="L1">Use only the configured local L2 to execute actions</option>
              {["auto", "L2"].map(id => <option key={id} value={id}>Compatible {id} · allow fallback to main vision API</option>)}
            </select>
            <small>L2 · {saved.l2_base_url}</small>
            {saved.skip_duplicate_l2 && d.tier === "auto" &&
              <small>The saved L2 matches the vision API URL and model with no separate key. Auto mode skips duplicate requests.</small>}
          </label>}
        </>}
    </>
  );
}

export function GatewayFields({ saved, draft, update }: Editor) {
  const live = architectureFor(draft.profile) === "B";
  const gw = activeGateway(draft);
  const change = (url: string, token: string) => update(live ? { live: { url, token } } : { gateway: { url, token } });
  return (
    <>
      <div className="field">
        <div className="row"><label htmlFor="gw-url">{draft.profile === "continuous" ? "Inference gateway URL" : live ? "Realtime gateway URL" : "Gateway URL"}</label>
          <button className="link" type="button" onClick={() => change(draft.profile === "continuous" ? LOCAL_CONTINUOUS : LOCAL_GATEWAY, "")}>Use local</button></div>
        <input id="gw-url" value={gw.url} spellCheck={false} onChange={e => change(e.target.value, "")}
          placeholder={draft.profile === "continuous" ? LOCAL_CONTINUOUS : "127.0.0.1:8780 or wss://team.example.com"} />
      </div>
      <Secret label="Gateway Token" value={gw.token} saved={gw.url.trim() === saved.gateway_url && saved.has_gateway_token}
        change={token => change(gw.url, token)} />
      <p>{draft.profile === "continuous" ? "While the mic is on, desktop frames stream continuously to this gateway, including before speech and between tasks. Turn the mic off or emergency-stop to end streaming. With keyboard-only input, frames are sent only during tasks."
        : live ? "The server must be configured for OpenAI Realtime or Gemini Live. The first audio segment still starts per task; mid-sentence reasoning is not yet verified."
        : "OpenSkydive gateway URL. The gateway configures the model, Compact or JSON output, and caching."}</p>
    </>
  );
}

export function VoiceFields({ draft: d, saved, update }: Editor) {
  const voice = draftVoice(d, saved);
  const transcribes = ["shared", "whisper", "gateway", "stream"].includes(voice);
  const streaming = voice === "stream" || (d.profile === "continuous" && voice === "gateway");
  const local = usesLocalAsr(d, saved);
  const legacy = d.voice === "auto" && ["local-realtime", "realtime"].includes(d.profile || "") && voice === "gateway";
  return (
    <>
      {d.profile !== "native-realtime" &&
        <div className="field">
          <div className="row">
            <label htmlFor="voice-input">Voice input</label>
            <button type="button" className="link"
              onClick={() => update({ voice: "stream", sttUrl: LOCAL_ASR, sttKey: "", clearSttKey: true })}>Use local ASR</button>
          </div>
          <select id="voice-input" value={voice} onChange={e => update({ voice: e.target.value as VoiceInput })}>
            {voice === "unavailable" && <option value="unavailable" disabled>{voiceLabels.unavailable}</option>}
            {voiceChoices(d.profile, d.provider).map(id => id !== "auto" &&
              <option value={id} key={id}>{voiceLabels[id]}</option>)}
          </select>
        </div>}
      {voice === "native" && <p>Speech goes directly to the gateway model above without transcription. Keyboard commands still work.</p>}
      {d.profile === "continuous" && voice === "native" &&
        <p>Voice commands are limited to 15 seconds. On a real desktop every input needs confirmation; read-only guidance is recommended first.</p>}
      {voice === "off" && <p>Microphone is off; existing transcription settings are preserved.</p>}
      {voice === "clip" && <p>Uploads the whole clip after a pause, limited to 6 seconds. Requires a model that supports audio. Use text corrections during the task.</p>}
      {streaming && <p>Audio goes only to the selected streaming recognition service; the final transcript goes to the vision model. Recording stops if the service is unavailable.</p>}
      {voice === "gateway" && !streaming && <p>{legacy ? "In compatibility mode, raw audio is used when the gateway explicitly disables transcription." :
        "Prefers gateway streaming recognition; falls back to per-utterance transcription on the same gateway when streaming is unsupported. The server decides the model."}</p>}
      {voice === "shared" && <p>The same endpoint must support audio transcription. Image-only model services can use a separate transcription service.</p>}
      {(voice === "whisper" || voice === "stream") && <>
        <div className="field">
          <label htmlFor="asr-url">Transcription service URL</label>
          <input id="asr-url" value={d.sttUrl} spellCheck={false}
            placeholder={voice === "stream" ? LOCAL_ASR : "e.g. http://127.0.0.1:8178/v1"}
            onChange={e => update({ voice, sttUrl: e.target.value, sttKey: "" })} />
        </div>
        <Secret label="Transcription API Key" value={d.sttKey} saved={savedSpeechKey(d, saved) && !(local && d.clearSttKey)}
          change={sttKey => update({ sttKey })} />
        {local && d.clearSttKey && savedSpeechKey(d, saved) && <p>Using local ASR will clear this endpoint's transcription key after saving.</p>}
        {voice === "stream" && !local && d.sttUrl.trim().replace(/\/+$/, "") === LOCAL_ASR &&
          <p>A key is set, so it only connects to an existing service. Choose "Use local ASR" to clear the key and enable auto-start.</p>}
      </>}
      {transcribes && <>
        {!streaming && <div className={voice === "gateway" ? "" : "fields"}>
          {voice !== "gateway" && <label className="field">
            Transcription model
            <input list="stt-list" value={d.sttModel} onChange={e => update({ sttModel: e.target.value })} />
            <datalist id="stt-list">{["whisper-1", "gpt-transcribe", "gpt-4o-mini-transcribe", "whisper-large-v3-turbo", "FunAudioLLM/SenseVoiceSmall"]
              .map(model => <option key={model} value={model} />)}</datalist>
          </label>}
          <label className="field">
            Recognition language
            <select value={d.language} onChange={e => update({ language: e.target.value })}>
              <option value="">Detect automatically</option><option value="zh">中文</option>
              <option value="en">English</option><option value="ja">日本語</option>
              {d.language && !["zh", "en", "ja"].includes(d.language) && <option value={d.language}>{d.language}</option>}
            </select>
          </label>
        </div>}
        <Toggle label="Auto-send after transcription" checked={d.autoSend} change={autoSend => update({ autoSend })} />
      </>}
      <Toggle label="Read questions and task results aloud" checked={d.tts} change={tts => update({ tts })} />
    </>
  );
}

export function Destinations({ draft: d, saved }: Editor) {
  const voice = draftVoice(d, saved);
  const gw = activeGateway(d);
  const codex = d.profile === null && d.provider === "codex";
  const target = d.profile !== null ? (gw.url.trim() || "Gateway URL required")
    : codex ? "Codex CLI → OpenAI" : d.provider === "mock" ? "Virtual script" : d.baseUrl.trim() || "Previous direct configuration";
  const local = !codex && d.profile === null && d.provider !== "mock" && d.tier !== "L3" && saved.l2_base_url;
  const screenTarget = local ? d.tier === "L1" ? local : local + " or " + target : target;
  const monitor = d.profile === null ? (d.provider === "mock" ? "" : target) : saved.gateway_monitor_origin;
  const audioTarget = voice === "off" ? "Off" : voice === "whisper" || voice === "stream" ? d.sttUrl.trim() || "Transcription URL required"
    : voice === "shared" ? "Same vision API" : voice === "clip" ? "Whole clip → gateway" : voice === "native" ? "Raw audio → gateway"
    : voice === "gateway" ? "Gateway ASR" : "Not configured";
  return (
    <section className="destinations" aria-live="polite">
      <h3>Data destinations</h3>
      <dl>
        <dt>Screenshots & instructions</dt><dd>{screenTarget}
          {d.output === "flash" && isFlashEndpoint(d) && (d.visionOnly ? " · full screen" : " · full screen or crop")}</dd>
        {saved.windows_uia && typeof saved.share_controls === "boolean" &&
          <><dt>Control hints</dt><dd>{d.shareControls && canShareControls(d, saved) ? screenTarget : "Not shared"}</dd></>}
        <dt>Microphone</dt><dd>{audioTarget}</dd>
        {!codex && d.holoEnabled && <><dt>Locator screenshots</dt><dd>Local Holo · only when refinement is needed</dd></>}
        {!codex && !d.holoEnabled && saved.grounder_base_url && saved.grounder_model &&
          !saved.grounder_base_url.startsWith("local://") && <>
            <dt>Locator screenshots</dt><dd>{saved.grounder_base_url}</dd>
          </>}
        {d.monitor && monitor && (d.profile !== null || local) && <>
          <dt>Text check</dt><dd>{monitor}</dd>
        </>}
      </dl>
      {d.profile !== null && <p>The gateway may call external services. Confirm the actual destinations with the deployer.</p>}
    </section>
  );
}
