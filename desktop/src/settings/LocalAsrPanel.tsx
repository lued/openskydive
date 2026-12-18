import { useEffect, useState } from "react";
import { localAsrError } from "../shared/connection";
import type { ClientSettings, LocalAsrStatus } from "../shared/types";

const labels: Record<LocalAsrStatus["state"], string> = {
  disabled: "Stopped", starting: "Checking local service", loading: "Loading speech model", downloading: "Downloading speech model",
  ready: "Ready", external: "Using existing service", failed: "Unavailable", stopping: "Stopping",
};

type Status = LocalAsrStatus & { connection_revision?: number };

export function LocalAsrPanel({ http, saved, onDownload }: {
  http: string; saved: ClientSettings; onDownload: () => void;
}) {
  const [status, setStatus] = useState<Status | undefined>(saved.local_asr);
  const [requesting, setRequesting] = useState(false);
  const [error, setError] = useState("");
  const url = http + "/api/audio/stream/local";
  const active = saved.local_asr?.enabled;
  useEffect(() => {
    if (!active || requesting) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      if (!document.hidden) {
        try {
          const response = await fetch(url, { signal: controller.signal, cache: "no-store" });
          if (!response.ok) throw new Error();
          const data: Status = await response.json();
          if (!controller.signal.aborted) setStatus(data);
        } catch {
          if (!controller.signal.aborted) setStatus(undefined);
        }
      }
      if (!controller.signal.aborted) timer = setTimeout(poll, 1500);
    }
    void poll();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [url, active, requesting]);

  async function download() {
    setRequesting(true);
    onDownload();
    setError("");
    try {
      const response = await fetch(url, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "download", connection_revision: saved.connection_revision }),
      });
      if (!response.ok) throw new Error();
      setStatus(await response.json());
    } catch {
      setError("Could not start the download. Check the saved settings and test again.");
    } finally {
      setRequesting(false);
    }
  }

  if (!saved.local_asr) return <p>This client service does not support auto-start. Update and restart.</p>;
  if (!active) return <p>Starts local SenseVoice and Silero VAD (CPU) automatically after saving, and then with the client. Tests can start it temporarily without opening the microphone.</p>;
  if (!status) return <p className="error">Could not read local ASR status.</p>;
  if (status.connection_revision != null && status.connection_revision !== saved.connection_revision) {
    return <p>Connection changed; reopen Settings.</p>;
  }
  const running = status.state === "ready" || status.state === "external";
  const failed = status.state === "failed";
  const missing = failed && ["models", "download"].includes(status.reason);
  return (
    <div className="asr-status">
      <strong role="status" className={running ? "ok" : failed ? "error" : ""}>
        Local ASR · {labels[status.state]}
      </strong>
      {status.state === "external" ? <p>Reuses the streaming recognizer already running; it keeps running when the client exits.</p> :
        <p>SenseVoice + Silero VAD · CPU · starts and stops with the client. Recognition begins when the microphone is on.</p>}
      {["starting", "loading", "downloading"].includes(status.state) && <progress aria-label="Preparing local ASR" />}
      {failed && status.reason !== "models" && <p>{localAsrError(status.reason)}</p>}
      {missing && <>
        <p>Speech models are downloaded from Hugging Face and GitHub. Only model files are downloaded; no audio is sent.</p>
        <button type="button" className="btn" disabled={requesting} onClick={download}>Download models and start</button>
        {error && <p className="error">{error}</p>}
      </>}
    </div>
  );
}
