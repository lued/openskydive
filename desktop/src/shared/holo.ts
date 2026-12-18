import { useEffect, useState } from "react";

type Worker = {
  state: "disabled" | "unloaded" | "loading" | "ready" | "busy" | "unloading" | "failed";
  precision?: "nf4" | "bf16";
  completed?: number;
  points?: number;
  recovery_attempted?: boolean;
  last_failure?: {
    reason: string; stage: string; exit_code?: number | null; os_error?: number | null;
    dependency?: string; python?: string;
  } | null;
  stage?: string;
  reason?: string;
  active: boolean;
  connection_revision: number;
  allocated_mib?: number;
  reserved_mib?: number;
  total_mib?: number;
  load_ms?: number;
  last_ms?: number;
};

export const holoLabels = {
  disabled: "Not configured", unloaded: "Not loaded", loading: "Loading", ready: "Ready",
  busy: "Locating", unloading: "Freeing VRAM", failed: "Unavailable",
};
export const holoStages: Record<string, string> = {
  restarting: "Process exited unexpectedly; restarting once", ready: "Loaded and ready", inference: "Locating",
  starting: "Starting helper process", libraries: "Preparing inference environment", torch: "Importing PyTorch",
  transformers: "Importing Transformers and image processor", qwen: "Importing Qwen3.5 model",
  cuda: "Checking CUDA and BF16 support", processor: "Loading image processor", quantization: "Configuring NF4 quantization",
  weights: "Loading model weights", finalizing: "Checking GPU and initializing",
};
export const holoReasons: Record<string, string> = {
  idle: "Released after idle. It will load in the background the next time locating is needed.",
  on_demand: "Loads in the background on first use, or you can load it ahead of time.",
  manual: "Auto-loading is paused. Click Load to keep using it.",
  cuda: "Requires a CUDA GPU with BF16 support.", checkpoint: "Check the model directory, weights and quantization options.",
  dependencies: "Failed to import dependencies. Verify the package versions in the Python environment used by the desktop client.",
  missing_dependency: "Missing dependencies. Check the Python interpreter used by the desktop client and its installed packages.",
  out_of_memory: "Out of GPU memory. Free VRAM or choose NF4, then retry.",
  system_memory: "Out of system or virtual memory. Free memory, then reload.",
  dll: "Could not load the runtime libraries. Check PyTorch, CUDA and bitsandbytes in the client Python environment.",
  permission: "Permission denied while starting the process or reading the model. Check access to the Python and model directories.",
  nf4_options: "NF4 requires merged weights. Disable the separate adapter, embedding offload and prefill graph.",
  spawn: "Could not start the helper process. Check the client Python environment.",
  protocol: "The locator process returned an invalid result; it was discarded.",
  timeout: "The locator process timed out and was stopped.", process: "The locator process exited.", model: "Model load or inference failed.",
};

export function useHoloWorker(http: string | undefined, paused = false) {
  const [worker, setWorker] = useState<Worker | null>(null);
  useEffect(() => {
    if (!http) {
      setWorker(null);
      return;
    }
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      if (!document.hidden) {
        try {
          const response = await fetch(http + "/api/holo", { signal: controller.signal, cache: "no-store" });
          if (!response.ok) throw new Error();
          const data = await response.json() as Worker;
          if (!controller.signal.aborted) setWorker(data);
        } catch {
          if (!controller.signal.aborted) setWorker(null);
        }
      }
      if (!controller.signal.aborted) timer = setTimeout(poll, 1500);
    }
    if (!paused) void poll();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [http, paused]);
  return [worker, setWorker] as const;
}

export function holoSummary(worker: Worker) {
  if (worker.state === "loading") return worker.stage === "restarting" || worker.recovery_attempted ? "Restarting" : "Loading";
  if (worker.state === "ready" && worker.completed) return "Located " + worker.completed + " times";
  return holoLabels[worker.state];
}

export function holoFailure(worker: Worker) {
  const problem = worker.last_failure;
  if (!problem) return holoReasons[worker.reason || ""];
  const parts = [
    holoStages[problem.stage],
    problem.python && "Python " + problem.python,
    problem.dependency,
    problem.os_error != null && "System error " + problem.os_error,
    problem.exit_code != null && "Exit code " + problem.exit_code,
  ].filter(Boolean);
  const advice = problem.reason === "dependencies" && problem.stage === "qwen"
    ? "Check that Transformers supports Qwen3_5ForConditionalGeneration and that the related dependencies are compatible."
    : holoReasons[problem.reason];
  return [parts.join(" · "), advice].filter(Boolean).join(". ");
}
