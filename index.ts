/**
 * llamacpp-progress — Pi extension for local inference endpoint metrics.
 *
 * Injects `return_progress: true` into streaming requests targeting localhost
 * endpoints and captures the `prompt_progress` SSE events to display real-time
 * prompt processing progress in the status bar.
 *
 * Unlike the original implementation, this does NOT replace the provider's
 * streamSimple. Instead it patches globalThis.fetch (which the OpenAI SDK
 * captures at client construction time) so that the raw HTTP response can be
 * tee'd and the copy scanned for progress SSE data while the original body
 * passes through unchanged to the SDK. This preserves full support for tool
 * calls, images, reasoning, chat templating, and all other provider features.
 *
 * Commands:
 *   /llamacpp-progress            Toggle display on/off
 *   /llamacpp-progress stats      Show current progress
 *   /llamacpp-progress widget     Toggle widget below editor
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface ProgressData {
  total: number;
  cache: number;
  processed: number;
  timeMs: number;
  fraction: number;
  timedFraction: number;
}

// ---------------------------------------------------------------------------
// URL helpers
// ---------------------------------------------------------------------------

function isLocalhostUrl(url: string): boolean {
  try {
    const u = new URL(url);
    return (
      u.hostname === "localhost" ||
      u.hostname === "127.0.0.1" ||
      u.hostname === "[::1]"
    );
  } catch {
    return false;
  }
}

function isLocalhost(model: any): boolean {
  const url: string = model?.baseUrl ?? model?.baseURL ?? "";
  return url.length > 0 && isLocalhostUrl(url);
}

// ---------------------------------------------------------------------------
// SSE stream parsing
// ---------------------------------------------------------------------------

async function parseSSEStream(
  readable: ReadableStream<Uint8Array>,
  onData: (data: Record<string, unknown>) => void,
): Promise<void> {
  const reader = readable.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed.startsWith("data: ")) continue;
        try {
          const data = JSON.parse(trimmed.slice(6)) as Record<string, unknown>;
          onData(data);
        } catch {
          // skip invalid JSON
        }
      }
    }
  } finally {
    reader.releaseLock();
  }
}

// ---------------------------------------------------------------------------
// Fetch patching
//
// The OpenAI SDK stores a reference to globalThis.fetch when the client is
// constructed.  Each streaming request creates a fresh client, so by patching
// here before any user message triggers an LLM call, the next client
// construction picks it up.
// ---------------------------------------------------------------------------

let originalFetch: typeof globalThis.fetch | null = null;
let parseErrorLogged = false;

function patchFetch(pi: ExtensionAPI): void {
  if (originalFetch) return;
  originalFetch = globalThis.fetch;

  globalThis.fetch = function patchedFetch(
    this: any,
    input: RequestInfo | URL,
    init?: RequestInit,
  ): Promise<Response> {
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.href
          : (input as Request).url;

    const method =
      init?.method ?? (input instanceof Request ? input.method : "GET");

    // Only intercept POST requests to localhost endpoints
    if (method === "POST" && isLocalhostUrl(url)) {
      return originalFetch!.call(this, input, init).then(async (response) => {
        if (!response.ok || !response.body) return response;

        try {
          const [body1, body2] = response.body.tee();

          // Parse the tee'd copy for progress events (fire-and-forget)
          parseSSEStream(body2, (data) => {
            const pp = data.prompt_progress as
              | Record<string, unknown>
              | undefined;
            if (pp) {
              const total = Number(pp.total) || 0;
              const processed = Number(pp.processed) || 0;
              const cache = Number(pp.cache) || 0;

              pi.events.emit("llamacpp:progress", {
                total,
                cache,
                processed,
                timeMs: Number(pp.time_ms) || 0,
                fraction: total > 0 ? processed / total : 0,
                timedFraction:
                  total > cache
                    ? Math.max(0, Math.min(1, (processed - cache) / (total - cache)))
                    : 0,
              } satisfies ProgressData);
            }

            const predicted = data.tokens_predicted;
            if (typeof predicted === "number") {
              pi.events.emit("llamacpp:tokens_predicted", predicted);
            }
          }).catch((err) => {
            // parsing errors are non-fatal, but log once for visibility
            if (!parseErrorLogged) {
              parseErrorLogged = true;
              console.warn("[llamacpp-progress] SSE parse failed:", (err as Error).message || err);
            }
          });

          // Strip hop-by-hop headers that could mislead the client about
          // content encoding / length of the new Response.
          const headers = new Headers(response.headers);
          headers.delete("content-encoding");
          headers.delete("content-length");
          headers.delete("transfer-encoding");

          return new Response(body1, {
            status: response.status,
            statusText: response.statusText,
            headers,
          });
        } catch {
          // Tee failure → return original response unmodified
          return response;
        }
      });
    }

    return originalFetch!.call(this, input, init);
  };
}

function unpatchFetch(): void {
  if (originalFetch) {
    globalThis.fetch = originalFetch;
    originalFetch = null;
  }
}

// ---------------------------------------------------------------------------
// Extension
// ---------------------------------------------------------------------------

export default function (pi: ExtensionAPI) {
  // ---- State ----
  let displayEnabled = true;
  let widgetEnabled = false;
  let widgetKey: string | null = null;
  let latestProgress: ProgressData | null = null;
  let latestTokensPredicted = 0;
  let uiTimer: ReturnType<typeof setInterval> | null = null;
  let fetchPatched = false;

  // ---- Listen for progress events from the parser ----

  pi.events.on("llamacpp:progress", (data: ProgressData) => {
    latestProgress = data;
  });

  pi.events.on("llamacpp:tokens_predicted", (count: number) => {
    latestTokensPredicted = count;
  });

  // ---- Inject return_progress into the provider payload ----

  pi.on("before_provider_request", (event, ctx) => {
    if (!isLocalhost(ctx.model)) return;

    const payload = event.payload as Record<string, unknown> | undefined;
    if (!payload || typeof payload !== "object") return;
    if (payload.stream !== true) return;

    if (payload.return_progress === undefined) {
      (payload as any).return_progress = true;
    }
  });

  // ---- Display helpers ----

  function promptRate(pp: ProgressData): number {
    return pp.timeMs > 0 ? Math.max(0, pp.processed - pp.cache) * 1000 / pp.timeMs : 0;
  }

  function updateDisplay(ctx?: ExtensionContext): void {
    if (!ctx?.ui) return;
    if (!displayEnabled || !isLocalhost(ctx.model)) {
      ctx.ui.setStatus("llamacpp", undefined);
      return;
    }

    const theme = ctx.ui.theme;
    const dim = (s: string) => theme.fg("dim", s);
    const muted = (s: string) => theme.fg("muted", s);
    const success = (s: string) => theme.fg("success", s);
    const warning = (s: string) => theme.fg("warning", s);

    if (!latestProgress) {
      ctx.ui.setStatus("llamacpp", muted("⚡ idle"));
      return;
    }

    const pp = latestProgress;
    const pct = Math.round(pp.timedFraction * 100);

    if (pp.fraction < 1) {
      const rate = promptRate(pp);
      const eta = rate > 0 ? ` ETA ${Math.ceil(Math.max(0, pp.total - pp.processed) / rate)}s` : "";
      ctx.ui.setStatus(
        "llamacpp",
        muted("⚡") +
          warning(` ${pct}%`) +
          dim(` ${pp.processed}/${pp.total}`) +
          dim(` ${rate.toFixed(1)} tok/s${eta}`) +
          dim(` ${(pp.timeMs / 1000).toFixed(1)}s`),
      );
    } else if (latestTokensPredicted > 0) {
      ctx.ui.setStatus(
        "llamacpp",
        muted("⚡") + dim(" gen ") + success(`${latestTokensPredicted} tok`),
      );
    } else {
      ctx.ui.setStatus("llamacpp", muted("⚡") + dim(" gen…"));
    }
  }

  function buildWidgetLines(): string[] {
    if (!latestProgress) return ["⚡ llamacpp: idle"];
    const pp = latestProgress;
    const pct = (pp.timedFraction * 100).toFixed(1);
    const overallPct = (pp.fraction * 100).toFixed(1);
    const rate = promptRate(pp);
    const eta = rate > 0 ? `  |  ETA: ${Math.ceil(Math.max(0, pp.total - pp.processed) / rate)}s` : "";
    const lines = [
      "⚡ llamacpp progress",
      `  Prompt: ${pp.processed}/${pp.total} tok (${pct}% adj, ${overallPct}% raw)  |  Speed: ${rate.toFixed(1)} tok/s`,
      `  Cache:  ${pp.cache} tok hit  |  Time: ${(pp.timeMs / 1000).toFixed(1)}s${eta}`,
    ];
    if (latestTokensPredicted > 0) {
      lines.push(`  Gen:    ${latestTokensPredicted} tokens predicted`);
    }
    return lines;
  }

  // ---- Events ----

  pi.on("session_start", async (_event, ctx) => {
    if (isLocalhost(ctx.model) && !fetchPatched) {
      patchFetch(pi);
      fetchPatched = true;
    }

    if (ctx.hasUI && !uiTimer) {
      uiTimer = setInterval(() => {
        updateDisplay(ctx);
        if (widgetEnabled && widgetKey) {
          if (latestProgress && latestProgress.fraction < 1) {
            ctx.ui.setWidget(widgetKey, buildWidgetLines(), { placement: "belowEditor" });
          } else {
            ctx.ui.setWidget(widgetKey, undefined);
          }
        }
      }, 200);
    }
  });

  pi.on("model_select", async (_event, ctx) => {
    if (isLocalhost(ctx.model)) {
      if (!fetchPatched) {
        patchFetch(pi);
        fetchPatched = true;
      }
    } else {
      if (fetchPatched) {
        unpatchFetch();
        fetchPatched = false;
      }
      updateDisplay(ctx);
    }
  });

  pi.on("turn_start", () => {
    latestProgress = null;
    latestTokensPredicted = 0;
  });

  pi.on("session_shutdown", () => {
    if (fetchPatched) {
      unpatchFetch();
      fetchPatched = false;
    }
    if (uiTimer) {
      clearInterval(uiTimer);
      uiTimer = null;
    }
  });

  // ---- Commands ----

  pi.registerCommand("llamacpp-progress", {
    description: "Toggle display. Args: on|off|stats|widget",
    handler: async (args, ctx) => {
      const sub = args.trim().toLowerCase();

      if (sub === "on") {
        displayEnabled = true;
        updateDisplay(ctx);
        ctx.ui.notify("llamacpp metrics: ON", "info");
      } else if (sub === "off") {
        displayEnabled = false;
        ctx.ui.setStatus("llamacpp", undefined);
        if (widgetKey) {
          ctx.ui.setWidget(widgetKey, undefined);
          widgetEnabled = false;
          widgetKey = null;
        }
        ctx.ui.notify("llamacpp metrics: OFF", "info");
      } else if (sub === "stats") {
        ctx.ui.notify(buildWidgetLines().join("\n"), "info");
      } else if (sub === "widget") {
        if (!ctx.hasUI) return;
        widgetEnabled = !widgetEnabled;
        if (widgetEnabled) {
          widgetKey = "llamacpp-progress";
          ctx.ui.setWidget(widgetKey, buildWidgetLines(), { placement: "belowEditor" });
          ctx.ui.notify("llamacpp widget: shown", "info");
        } else {
          if (widgetKey) ctx.ui.setWidget(widgetKey, undefined);
          widgetKey = null;
          ctx.ui.notify("llamacpp widget: hidden", "info");
        }
      } else {
        displayEnabled = !displayEnabled;
        if (!displayEnabled) {
          ctx.ui.setStatus("llamacpp", undefined);
          if (widgetKey) {
            ctx.ui.setWidget(widgetKey, undefined);
            widgetEnabled = false;
            widgetKey = null;
          }
        }
        ctx.ui.notify(`llamacpp metrics: ${displayEnabled ? "ON" : "OFF"}`, "info");
      }
    },
  });
}
