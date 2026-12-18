import type {
  AutoOverlayEvent,
  ClientSettings,
  ConfirmAlternative,
  ConfirmRequest,
  DaemonStatus,
  FrameMessage,
  OverlayEventMessage,
  ProviderTestResult,
  TimelineItem,
  TranscribeResult,
} from "./types";

export interface StreamingAudioHandlers {
  onReady?: (backend: string) => void;
  onVad?: (speaking: boolean) => void;
  onPartial?: (text: string) => void;
  onFinal?: (text: string, latencyMs: number) => void;
  onUnavailable?: (reason: string, backend?: string) => void;
  onClose?: () => void;
}

export interface StreamingAudioHandle {
  sendPcm: (pcm16: ArrayBuffer) => void;
  setAgentActive: (active: boolean) => void;
  flush: () => Promise<boolean>;
  reset: () => void;
  close: () => void;
  isOpen: () => boolean;
}

export interface DaemonClientHandlers {
  onConnectionChange: (connected: boolean) => void;
  onSnapshot: (status: DaemonStatus, settings: ClientSettings) => void;
  onSettings: (settings: ClientSettings) => void;
  onStatusPatch: (patch: Partial<DaemonStatus>) => void;
  onConfirmRequest: (req: ConfirmRequest | null) => void;
  onTimeline: (item: TimelineItem) => void;
  onOverlay: (msg: OverlayEventMessage) => void;
  onFrame: (frame: FrameMessage) => void;
  onSpokenMessage?: (text: string) => void;
  onVoiceStopped?: () => void;
}

const plannerNames = new Map([
  ["flash", "DeepSeek Flash"], ["direct", "Direct model"], ["step", "Step gateway"],
  ["realtime", "Realtime gateway"], ["continuous", "B · Continuous session"], ["mock", "Scripted demo"],
  ["l0", "L0 local shortcuts"],
]);

export function plannerSummary(planner?: string, proposal?: string): string {
  const name = plannerNames.get(planner || "");
  if (!name) return "";
  return proposal && planner !== "l0"
    ? name + " returned " + proposal + "; verified locally before execution"
    : "Selected " + name + " for this turn";
}

function controlFailure(code: string, cause: unknown): string {
  switch (cause) {
    case "disabled": return "Target control is disabled; no action was executed.";
    case "ambiguous": return "Multiple controls share that name or overlap; no action was executed. Specify which one.";
    case "partial": return "Could not read the window controls completely; no action was executed. Wait for the window to load and retry.";
    case "mismatch": return "The name or number points to a different control than the suggested position; no action was executed.";
    case "distance": return "Suggested position is too far from the given control; no action was executed.";
    case "taskbar": return "Could not verify that icon on the taskbar; no action was executed.";
    case "outside_view": return "The corrected position is outside this turn screenshot; no action was executed.";
    case "unresolved": return "The target is still unclear after re-observing; no action was executed.";
    case "foreground_changed": return "The foreground window changed; no action was executed. Switch back to the target window.";
    case "pixels_changed": return "The target area changed while preparing the action; no action was executed.";
    case "window_moved": return "The target window moved or resized; no action was executed.";
    case "display_changed": return "The screen size changed; no action was executed.";
    case "capture_failed": return "Could not capture the target again before acting; no action was executed.";
    case "control_mismatch": return "Could not verify the original control's identity or position before acting; no action was executed.";
    default: return code === "control_changed" ? "The window or target changed; no action was executed." : "The target could not be verified locally; no action was executed.";
  }
}

export class DaemonClient {
  private ws: WebSocket | null = null;
  private wsUrl: string;
  private httpUrl: string;
  private handlers: DaemonClientHandlers;
  private reconnectTimer: number | null = null;
  private destroyed = false;
  private revision?: number;
  private wantFrames = false;

  constructor(httpUrl: string, wsUrl: string, handlers: DaemonClientHandlers) {
    this.httpUrl = httpUrl.replace(/\/$/, "");
    this.wsUrl = wsUrl;
    this.handlers = handlers;
  }

  connect(): void {
    this.destroyed = false;
    this.openSocket();
  }

  disconnect(): void {
    this.destroyed = true;
    if (this.reconnectTimer !== null) {
      window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.ws) {
      this.ws.close();
      this.ws = null;
    }
  }

  setWantFrames(enabled: boolean): void {
    this.wantFrames = enabled;
    this.send({ type: "frames", enabled });
  }

  startTask(text: string, source: "text" | "voice" = "text", utterance?: string): boolean {
    return this.send({ type: "task", text, source, utterance, revision: this.revision });
  }

  sendGuidance(text: string): boolean {
    return this.send({ type: "message", text, revision: this.revision });
  }

  stop(reason = "user"): void {
    this.handlers.onOverlay({ kind: "clear" });
    this.send({ type: "stop", reason });
  }

  resume(): void {
    this.send({ type: "resume" });
  }

  resolveConfirmation(approved: boolean, requestId: string, hudClick = false, alternative?: ConfirmAlternative): boolean {
    if (alternative && (approved || !requestId)) return false;
    return this.send({
      type: "confirm", approved, request_id: requestId, ...(hudClick && { hud_click: true }),
      ...(alternative && { alternative }),
    });
  }

  setRecording(enabled: boolean): void {
    this.send({ type: "recording", enabled });
  }

  clearAnnotations(): void {
    this.send({ type: "clear_annotations" });
  }

  setVoiceState(state: "idle" | "listening" | "speaking", utterance?: string): void {
    this.send({ type: "voice_state", state, utterance, revision: this.revision });
  }

  sendAudioChunk(pcm16: ArrayBuffer): boolean {
    const ws = this.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN || ws.bufferedAmount + pcm16.byteLength > 32000) {
      return false;
    }
    ws.send(pcm16);
    return true;
  }

  endAudio(): void {
    this.send({ type: "audio_end", revision: this.revision });
  }

  interruptForSpeech(): void {
    this.send({ type: "speech_interrupt", revision: this.revision });
  }

  openStreamingAudio(handlers: StreamingAudioHandlers, revision?: number): StreamingAudioHandle {
    const audioWsUrl = new URL(this.wsUrl.replace(/\/ws(\?.*)?$/, "/ws/audio$1"));
    if (revision !== undefined) audioWsUrl.searchParams.set("revision", String(revision));
    const ws = new WebSocket(audioWsUrl);
    ws.binaryType = "arraybuffer";
    let settled = false;
    let ready = false;
    let flushed: ((ok: boolean) => void) | undefined;

    const failTimer = window.setTimeout(() => {
      if (!settled) {
        settled = true;
        try {
          ws.close();
        } catch {
          // ignore
        }
        handlers.onUnavailable?.("streaming_timeout");
      }
    }, 8000);

    ws.onmessage = (ev) => {
      if (typeof ev.data !== "string") return;
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(ev.data) as Record<string, unknown>;
      } catch {
        return;
      }
      const mtype = String(msg.type || "");
      if (mtype === "ready") {
        if (settled) return;
        window.clearTimeout(failTimer);
        settled = true;
        if (msg.sample_rate !== undefined && msg.sample_rate !== 16000) {
          ws.close();
          handlers.onUnavailable?.("incompatible_sample_rate");
          return;
        }
        ready = true;
        handlers.onReady?.(String(msg.backend || "sherpa-onnx"));
      } else if (mtype === "unavailable" || mtype === "error") {
        window.clearTimeout(failTimer);
        if (!settled) {
          settled = true;
          handlers.onUnavailable?.(
            String(msg.error || msg.reason || "unavailable"),
            mtype === "unavailable" && typeof msg.backend === "string" ? msg.backend : undefined,
          );
        } else if (ready) {
          ready = false;
          ws.close();
          handlers.onClose?.();
        }
      } else if (!ready) {
        return; // A failed probe must not deliver a second command via late ASR events.
      } else if (mtype === "flushed") {
        flushed?.(true);
      } else if (mtype === "vad") {
        handlers.onVad?.(Boolean(msg.speaking));
      } else if (mtype === "partial") {
        handlers.onPartial?.(String(msg.text || ""));
      } else if (mtype === "final") {
        handlers.onFinal?.(String(msg.text || ""), Number(msg.latency_ms || 0));
      }
    };

    ws.onerror = () => {
      window.clearTimeout(failTimer);
      if (!settled) {
        settled = true;
        handlers.onUnavailable?.("ws_error");
      }
    };

    ws.onclose = () => {
      flushed?.(false);
      window.clearTimeout(failTimer);
      if (!settled) {
        settled = true;
        handlers.onUnavailable?.("ws_closed");
      } else if (ready) {
        ready = false;
        handlers.onClose?.();
      }
    };

    return {
      sendPcm: (pcm16: ArrayBuffer) => {
        if (ready && ws.readyState === WebSocket.OPEN) {
          if (ws.bufferedAmount + pcm16.byteLength > 32000) {
            ws.close();
            ready = false;
            handlers.onClose?.();
            return;
          }
          ws.send(pcm16);
        }
      },
      setAgentActive: (active: boolean) => {
        if (ready && ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: "mode", active: Boolean(active) }));
        }
      },
      flush: async () => {
        if (!ready || ws.readyState !== WebSocket.OPEN || flushed) return false;
        return new Promise<boolean>((resolve) => {
          const timer = window.setTimeout(() => flushed?.(false), 2500);
          flushed = ok => {
            window.clearTimeout(timer);
            flushed = undefined;
            resolve(ok);
          };
          ws.send(JSON.stringify({ type: "flush" }));
        });
      },
      reset: () => {
        if (ready && ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: "reset" }));
        }
      },
      close: () => {
        flushed?.(false);
        window.clearTimeout(failTimer);
        settled = true;
        ready = false;
        try {
          ws.close();
        } catch {
          // ignore
        }
      },
      isOpen: () => ready && ws.readyState === WebSocket.OPEN,
    };
  }

  async updateSettings(patch: Record<string, unknown>): Promise<ClientSettings> {
    const res = await fetch(`${this.httpUrl}/api/settings`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(patch),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({ error: res.statusText }));
      throw new Error(err.error || "Failed to update settings");
    }
    return (await res.json()) as ClientSettings;
  }

  async testProviderConnection(params: { base_url?: string; api_key?: string }): Promise<ProviderTestResult> {
    const res = await fetch(`${this.httpUrl}/api/provider/test`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(params),
    });
    const data = (await res.json().catch(() => ({ ok: false, status: res.status, latency_ms: 0, models: [], error: res.statusText }))) as ProviderTestResult;
    return data;
  }

  async transcribeAudio(
    wavBlob: Blob,
    opts?: { language?: string; model?: string; revision?: number; signal?: AbortSignal },
  ): Promise<TranscribeResult> {
    const qs = new URLSearchParams();
    if (opts?.language) qs.set("language", opts.language);
    if (opts?.model) qs.set("model", opts.model);
    if (opts?.revision !== undefined) qs.set("revision", String(opts.revision));
    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    const res = await fetch(`${this.httpUrl}/api/audio/transcribe${suffix}`, {
      method: "POST",
      headers: { "Content-Type": wavBlob.type || "audio/wav" },
      body: wavBlob,
      signal: opts?.signal,
    });
    const data = (await res.json().catch(() => ({
      ok: false,
      status: res.status,
      latency_ms: 0,
      text: "",
      error: res.statusText || "Transcription failed",
    }))) as TranscribeResult;
    return data;
  }

  async startVoiceClip(wav: Blob, revision: number, signal?: AbortSignal): Promise<void> {
    const res = await fetch(`${this.httpUrl}/api/session/start?revision=${revision}`, {
      method: "POST", headers: { "Content-Type": "audio/wav" }, body: wav, signal,
    });
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      throw new Error(data.error || `Could not submit voice (HTTP ${res.status})`);
    }
  }

  async fetchSettings(): Promise<ClientSettings> {
    const res = await fetch(`${this.httpUrl}/api/settings`);
    if (!res.ok) {
      throw new Error(`Failed to fetch settings (HTTP ${res.status})`);
    }
    return (await res.json()) as ClientSettings;
  }

  private send(payload: Record<string, unknown>): boolean {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return false;
    this.ws.send(JSON.stringify(payload));
    return true;
  }

  private openSocket(): void {
    if (this.destroyed) return;
    // Opt out before the server queues a potentially large first screenshot.
    const url = new URL(this.wsUrl);
    if (!this.wantFrames) url.searchParams.set("frames", "0");
    const ws = new WebSocket(url);
    this.ws = ws;

    ws.onopen = () => {
      if (this.ws !== ws || this.destroyed) return;
      this.handlers.onConnectionChange(true);
      this.send({ type: "frames", enabled: this.wantFrames });
    };

    ws.onclose = () => {
      if (this.ws !== ws) return;
      this.handlers.onOverlay({ kind: "clear" });
      this.handlers.onConnectionChange(false);
      if (!this.destroyed) {
        this.reconnectTimer = window.setTimeout(() => this.openSocket(), 1400);
      }
    };

    ws.onerror = () => {
      // handled by onclose reconnect
    };

    ws.onmessage = (ev) => {
      if (this.ws !== ws || this.destroyed || typeof ev.data !== "string") return;
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(ev.data) as Record<string, unknown>;
      } catch {
        return;
      }
      this.handleMessage(msg);
    };
  }

  private handleMessage(msg: Record<string, unknown>): void {
    const mtype = msg.type;
    if (mtype === "snapshot") {
      const data = msg.data as { status: DaemonStatus; settings: ClientSettings };
      if (data?.status && data?.settings) {
        this.revision = data.settings.connection_revision;
        this.handlers.onSnapshot(data.status, data.settings);
        this.handlers.onConfirmRequest(data.status.confirmation || null);
        this.handlers.onOverlay({
          kind: "state",
          state: data.status.state,
          runtime: data.status.runtime,
          screen: data.status.screen,
        });
      }
      return;
    }
    if (mtype === "voice_state") {
      const state = msg.data as { state?: string; client?: boolean };
      if (state?.state === "stopped" && state.client === false) this.handlers.onVoiceStopped?.();
      return;
    }
    if (mtype === "settings") {
      this.revision = (msg.data as ClientSettings).connection_revision;
      this.handlers.onSettings(msg.data as ClientSettings);
      return;
    }
    if (mtype === "frame") {
      this.handlers.onFrame(msg.data as FrameMessage);
      return;
    }
    if (mtype === "error") {
      this.handlers.onTimeline({
        id: `err-${Date.now()}-${Math.random()}`,
        kind: "error",
        text: String(msg.message || "Error"),
        ts: Date.now(),
      });
      return;
    }
    if (mtype !== "event") return;

    const event = msg.event as { type: string; data: Record<string, unknown>; ts?: number };
    if (!event) return;
    const etype = event.type;
    const data = event.data || {};
    const now = Date.now();

    if (etype === "state") {
      const st = String(data.state || "idle") as DaemonStatus["state"];
      const patch: Partial<DaemonStatus> = {
        state: st,
        active: st !== "idle",
      };
      if (typeof data.session_id === "string") patch.session_id = data.session_id;
      if (typeof data.task === "string") patch.task = data.task;
      this.handlers.onStatusPatch(patch);
      // Guide can finish only milliseconds after an annotation. Preserve its
      // lifetime across successful completion and periodic idle snapshots.
      if (st === "idle") {
        this.handlers.onConfirmRequest(null);
        if (data.status && data.status !== "done") this.handlers.onOverlay({ kind: "clear" });
      } else if (st === "running" && patch.session_id && patch.task) {
        this.handlers.onOverlay({ kind: "clear" });
      }
      this.handlers.onOverlay({ kind: "state", state: st });
      return;
    }

    if (etype === "gateway_session") {
      this.handlers.onStatusPatch({ route: String(data.route || "") || null });
      return;
    }

    if (etype === "task" || (etype === "user_message" && !data.confirm)
        || (etype === "confirm_result" && data.alternative === "point")) {
      this.handlers.onStatusPatch?.({ planner: "", first_proposal: "" });
    }

    const local = etype === "tier" && data.tier === "L0";
    if (local || (etype === "observation" && data.path_start === true) || etype === "model_proposal") {
      const planner = local ? "l0" : String(data.planner || "");
      const proposal = etype === "model_proposal" ? String(data.kind || "") : "";
      const text = plannerSummary(planner, proposal);
      if (text) {
        this.handlers.onStatusPatch?.({ planner, first_proposal: proposal });
        this.handlers.onTimeline({ id: etype + "-" + now, kind: "message", ts: now, text });
      }
    }

    if (etype === "observation" && typeof data.control_hint_count === "number") {
      this.handlers.onTimeline({
        id: "hints-" + now, kind: "message", ts: now,
        text: data.control_hint_count > 0 ? `Attached ${data.control_hint_count} control hints this turn` : "No control hints to share this turn",
      });
      return;
    }

    if (etype === "grounding_rejected" && data.reason === "distance") {
      this.handlers.onTimeline({
        id: "grounding-review-" + now, kind: "message", ts: now,
        text: "Holo's suggested position was too far from the target; the suggestion was discarded. Check the original position.",
      });
      return;
    }

    if (etype === "grounding" && data.source === "windows_uia") {
      this.handlers.onTimeline({
        id: `uia-${now}`, kind: "message", ts: now,
        text: `Windows ${data.surface === "taskbar" ? "taskbar" : "control"} location · ${data.role}  (${data.original}) → (${data.refined})`,
      });
      return;
    }

    if (etype === "key_progress") {
      this.handlers.onTimeline({
        id: `direction-${now}-${data.sent}`, kind: "message", ts: now,
        text: `Sent ${data.sent}/${data.total} arrow keys · ${data.key}`,
      });
      return;
    }

    if (etype === "reobserve" && (data.reason === "invalid_envelope" || data.reason === "direction_conflict")) {
      this.handlers.onTimeline({
        id: "retry-" + now, kind: "message", ts: now,
        text: data.reason === "invalid_envelope"
          ? "The model did not return a single valid action; this reply was discarded and the screen re-observed."
          : "The model suggestion did not match the instruction; it was blocked and the screen re-observed.",
      });
      return;
    }

    if (etype === "reobserve" && data.reason === "control_retry") {
      this.handlers.onTimeline({
        id: "control-" + now, kind: "message", ts: now,
        text: "Not clicked yet. Re-observing the current window to verify the target position.",
      });
      return;
    }

    if (etype === "reobserve" && data.reason === "search_conflict") {
      this.handlers.onTimeline({
        id: "search-" + now, kind: "message", ts: now,
        text: "Blocked an uncertain search action; re-checking the search box.",
      });
      return;
    }

    if (etype === "entry_verification" && data.status === "unknown") {
      this.handlers.onTimeline({
        id: "entry-" + now, kind: "message", ts: now,
        text: "Input sent, but the editor did not provide enough information to verify the text. Check the document.",
      });
      return;
    }

    if (etype === "thought") {
      this.handlers.onTimeline({
        id: `t-${now}-${Math.random()}`,
        kind: "thought",
        text: String(data.text || ""),
        ts: now,
      });
      return;
    }

    if (etype === "message") {
      const text = String(data.text || "");
      this.handlers.onTimeline({
        id: `m-${now}-${Math.random()}`,
        kind: "message",
        text,
        ts: now,
      });
      if (text) {
        this.handlers.onSpokenMessage?.(text);
      }
      return;
    }

    if (etype === "action") {
      this.handlers.onStatusPatch({ step: Number(data.step || 0) });
      const description = String(data.describe || "action");
      const action = data.action as { type?: string } | undefined;
      const text = data.focus_blocked
        ? `Focus mismatch; did not execute ${description}`
        : data.ok === false
          ? `Did not complete ${description} · ${data.detail || "action failed"}`
          : action?.type === "key" && data.ok
            ? `Key sent · ${description}`
            : description;
      this.handlers.onTimeline({
        id: `a-${now}-${Math.random()}`,
        kind: "action",
        text,
        detail: String(data.detail || ""),
        ok: Boolean(data.ok),
        ts: now,
      });
      return;
    }

    if (etype === "auto_overlay") {
      this.handlers.onOverlay({
        kind: "auto_overlay",
        item: data as unknown as AutoOverlayEvent,
      });
      return;
    }

    if (etype === "annotation") {
      this.handlers.onOverlay({
        kind: "annotation",
        annotation: (data.annotation as Record<string, unknown>) || {},
        expires_at: Number(data.expires_at || Date.now() / 1000 + 4),
      });
      return;
    }

    if (etype === "annotation_clear") {
      this.handlers.onOverlay({ kind: "clear" });
      return;
    }

    if (etype === "confirm_request") {
      this.handlers.onConfirmRequest(data as unknown as ConfirmRequest);
      return;
    }

    if (etype === "confirm_result") {
      this.handlers.onConfirmRequest(null);
      return;
    }

    if (etype === "ask") {
      const text = String(data.text || "");
      this.handlers.onTimeline({
        id: `ask-${now}-${Math.random()}`,
        kind: "ask",
        text,
        ts: now,
      });
      if (text) this.handlers.onSpokenMessage?.(text);
      return;
    }

    if (etype === "done") {
      const result = String(data.text || "Task finished.");
      const text = data.reason === "entry_checked" && data.text_verification === "matched"
        ? "Verified the text at the caret; check the target document."
        : data.reason === "click_dispatched" && data.effect === "toggled" ? "Clicked once; switch state verified as changed."
        : data.reason === "click_dispatched" && data.effect === "selected" ? "Clicked once; target verified as selected."
        : data.reason === "click_dispatched" && data.effect === "control_unchanged" ? "Clicked once; target control state unchanged; please verify."
        : data.reason === "click_dispatched" && data.effect === "changed" ? "Screen changed after click; verify the actual effect."
        : data.reason === "click_dispatched" && data.effect === "unchanged" ? "Clicked once; no screen change detected; please verify."
        : data.reason === "click_dispatched" ? "Click sent; actual effect not yet verified."
        : data.verification === "unknown" && data.reason !== "preview_only" ? "Result unverified · " + result : result;
      this.handlers.onTimeline({
        id: `done-${now}-${Math.random()}`,
        kind: "done",
        text,
        ts: now,
      });
      this.handlers.onSpokenMessage?.(text);
      return;
    }

    if (etype === "error") {
      const code = String(data.code || "");
      let protection = "";
      if (code === "click_not_sent") {
        protection = "Model gave no click position; no action was executed. Confirm the target is visible on screen.";
      } else if (code === "click_scope") {
        protection = "The model suggestion exceeded the single-click instruction; it was blocked.";
      } else if (code === "click_uncertain") {
        protection = "Click result uncertain; stopped retrying. Check the target window.";
      } else if (code === "client_obscured") {
        protection = "The target is covered by the orb; no action was executed. Move the orb and retry.";
      } else if (code === "control_changed" || code === "control_conflict") {
        protection = controlFailure(code, data.cause);
      } else if (code === "invalid_envelope") {
        protection = "Could not identify a single action in the model reply; stopped. No part of this reply was executed.";
      } else if (code === "direction_conflict") {
        protection = "The model suggestion does not match the arrow-key instruction; stopped. Check focus or the requested direction.";
      } else if (code === "protected_document") {
        protection = "Switch away from the OpenSkydive config file first, then retry.";
      } else if (code === "protected_screen") {
        switch (data.reason) {
          case "client_window": protection = "Collapse the OpenSkydive window, switch to the target window, then retry."; break;
          case "client_caption": protection = "Switch away from the OpenSkydive console or settings page, then retry."; break;
          default: protection = "The foreground window is protected; switch to the target window and retry.";
        }
      }
      this.handlers.onOverlay({ kind: "clear" });
      this.handlers.onTimeline({
        id: `e-${now}-${Math.random()}`,
        kind: "error",
        code,
        text: protection || String(data.message || "Error"),
        detail: String(data.hint || ((code === "control_conflict" || code === "control_changed") && data.message) || ""),
        ts: now,
      });
      return;
    }

    if (etype === "recording_saved") {
      this.handlers.onTimeline({
        id: `rec-${now}-${Math.random()}`,
        kind: "recording",
        text: `Trajectory saved (${data.steps ?? 0} steps)`,
        detail: String(data.path || ""),
        ok: true,
        ts: now,
      });
    }
  }
}
