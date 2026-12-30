// [Reason] Centralize audio MIME detection, safe play, and diagnostics for reliable playback.

export const AUDIO_LOG_PREFIX = "[AudioPlayer]";

/** Trim whitespace from stored URLs so the media element requests the correct object. */
export function normalizeAudioUrl(url: string | null | undefined): string {
  if (!url) return "";
  return url.trim();
}

const AUDIO_MIME_BY_EXTENSION: Record<string, string> = {
  wav: "audio/wav",
  wave: "audio/wav",
  mp3: "audio/mpeg",
  mpeg: "audio/mpeg",
  ogg: "audio/ogg",
  oga: "audio/ogg",
  m4a: "audio/mp4",
  aac: "audio/aac",
  webm: "audio/webm",
  flac: "audio/flac",
};

/** Derive MIME type from URL path extension; returns undefined when unknown. */
export function getAudioMimeTypeFromUrl(
  url: string | null | undefined
): string | undefined {
  const normalized = normalizeAudioUrl(url);
  if (!normalized) return undefined;

  const path = normalized.split("?")[0]?.split("#")[0] ?? "";
  const extension = path.split(".").pop()?.toLowerCase();
  if (!extension) return undefined;

  return AUDIO_MIME_BY_EXTENSION[extension];
}

/** Map MediaError codes to user-facing messages. */
export function getAudioErrorMessage(error: MediaError | null): string {
  if (!error) {
    return "An unknown audio error occurred.";
  }

  switch (error.code) {
    case MediaError.MEDIA_ERR_ABORTED:
      return "Audio loading was aborted.";
    case MediaError.MEDIA_ERR_NETWORK:
      return "Network error while loading audio. Check your connection.";
    case MediaError.MEDIA_ERR_DECODE:
      return "Audio could not be decoded. The file may be corrupted or unsupported.";
    case MediaError.MEDIA_ERR_SRC_NOT_SUPPORTED:
      // [Reason] Browsers also use this code for failed downloads, so don't blame the format alone.
      return "Audio could not be loaded. Check your connection and press play to try again.";
    default:
      return "Failed to load or play audio.";
  }
}

// [Reason] Tell users which browsers to switch to when audio will not play.
export const SUPPORTED_BROWSERS = "Chrome, Edge, Firefox, Safari (latest versions)";

// [Reason] Hard refresh shortcuts differ by browser and OS, so show only the one that works for this user.
export function getBrowserHelp(
  userAgent: string,
  maxTouchPoints = 0
): { browser: string; hardRefresh: string | null } {
  // [Reason] Edge and Opera also contain "Chrome", and Chrome contains "Safari", so order matters.
  const browser = /Edg(e|A|iOS)?\//.test(userAgent)
    ? "Edge"
    : /OPR\//.test(userAgent)
      ? "Opera"
      : /(Firefox|FxiOS)\//.test(userAgent)
        ? "Firefox"
        : /(Chrome|CriOS)\//.test(userAgent)
          ? "Chrome"
          : /Version\/.*Safari\//.test(userAgent)
            ? "Safari"
            : "Unknown browser";

  const isMac = /Macintosh/.test(userAgent);
  // [Reason] iPads identify as Macs but have touch; phones and tablets have no hard refresh shortcut.
  const isMobile =
    /Android|iPhone|iPad|Mobile/.test(userAgent) || (isMac && maxTouchPoints > 1);
  if (isMobile) return { browser, hardRefresh: null };
  if (!isMac) return { browser, hardRefresh: "Ctrl + Shift + R" };
  return {
    browser,
    hardRefresh: browser === "Safari" ? "Cmd + Option + R" : "Cmd + Shift + R",
  };
}

// [Reason] Carries a user-facing message that says why the download failed, which MediaError cannot.
export class AudioDownloadError extends Error {}

type FetchAudioOptions = {
  signal?: AbortSignal;
  retryDelaysMs?: number[];
};

// [Reason] Recover from failed media loads by bypassing the browser cache and retrying brief network drops.
export async function fetchAudioBlob(
  url: string,
  { signal, retryDelaysMs = [1000, 2000] }: FetchAudioOptions = {}
): Promise<Blob> {
  for (let attempt = 0; ; attempt += 1) {
    let status: number | undefined;
    try {
      const response = await fetch(url, { cache: "reload", signal });
      if (response.ok) {
        const data = await response.arrayBuffer();
        return new Blob([data], {
          type:
            getAudioMimeTypeFromUrl(url) ??
            response.headers.get("content-type") ??
            "",
        });
      }
      status = response.status;
    } catch (error) {
      if (signal?.aborted) throw error;
    }

    // [Reason] A missing or forbidden file will not appear on retry, so report it immediately.
    if (status !== undefined && status >= 400 && status < 500 && status !== 429) {
      throw new AudioDownloadError(`Audio file is unavailable (HTTP ${status}).`);
    }
    if (attempt >= retryDelaysMs.length) {
      throw new AudioDownloadError(
        status === undefined
          ? "Could not download the audio. Check your connection and press play to try again."
          : `Audio server error (HTTP ${status}). Press play to try again.`
      );
    }
    await new Promise((resolve) => setTimeout(resolve, retryDelaysMs[attempt]));
    signal?.throwIfAborted();
  }
}

export function logAudioDiagnostic(
  event: string,
  details: Record<string, unknown> = {}
): void {
  console.log(AUDIO_LOG_PREFIX, event, {
    timestamp: new Date().toISOString(),
    ...details,
  });
}

type SafePlayOptions = {
  showToastOnFailure?: boolean;
  onFailure?: (message: string) => void;
};

type AudioSourceSelection =
  | "currentSrc"
  | "src"
  | "sourceElement"
  | "none"
  | "fallback";

type AudioSourceResolution = {
  currentSrc: string;
  src: string;
  sourceElementSrc: string;
  resolvedUrl: string;
  selectedFrom: AudioSourceSelection;
};

// [Reason] Support both <audio src> and <audio><source></audio> when validating playback.
function resolveAudioSource(audio: HTMLAudioElement): AudioSourceResolution {
  const currentSrc = audio.currentSrc ?? "";
  const src = audio.src ?? "";
  const sourceElementSrc = audio.querySelector("source")?.src ?? "";

  if (currentSrc) {
    return {
      currentSrc,
      src,
      sourceElementSrc,
      resolvedUrl: currentSrc,
      selectedFrom: "currentSrc",
    };
  }

  if (src) {
    return {
      currentSrc,
      src,
      sourceElementSrc,
      resolvedUrl: src,
      selectedFrom: "src",
    };
  }

  if (sourceElementSrc) {
    return {
      currentSrc,
      src,
      sourceElementSrc,
      resolvedUrl: sourceElementSrc,
      selectedFrom: "sourceElement",
    };
  }

  return {
    currentSrc,
    src,
    sourceElementSrc,
    resolvedUrl: "",
    selectedFrom: "none",
  };
}

function logSourceResolution(
  context: string,
  resolution: AudioSourceResolution,
  extra: Record<string, unknown> = {}
): void {
  logAudioDiagnostic("source-resolution", {
    context,
    currentSrc: resolution.currentSrc || "(empty)",
    src: resolution.src || "(empty)",
    sourceElementSrc: resolution.sourceElementSrc || "(empty)",
    selectedFrom: resolution.selectedFrom,
    resolvedUrl: resolution.resolvedUrl || "(empty)",
    ...extra,
  });
}

function audioFallbackUrl(resolution: AudioSourceResolution): string {
  return (
    resolution.resolvedUrl ||
    resolution.currentSrc ||
    resolution.src ||
    resolution.sourceElementSrc ||
    "(unknown)"
  );
}

async function attemptAudioPlay(
  audio: HTMLAudioElement,
  context: string,
  resolution: AudioSourceResolution,
  usedFallback: boolean,
  options: SafePlayOptions
): Promise<boolean> {
  const { showToastOnFailure = true, onFailure } = options;

  try {
    await audio.play();
    logAudioDiagnostic("play-resolved", {
      context,
      currentSrc: resolution.currentSrc || "(empty)",
      src: resolution.src || "(empty)",
      sourceElementSrc: resolution.sourceElementSrc || "(empty)",
      selectedFrom: usedFallback ? "fallback" : resolution.selectedFrom,
      usedFallback,
      url: audio.currentSrc || audioFallbackUrl(resolution),
      readyState: audio.readyState,
    });
    return true;
  } catch (error) {
    const isAutoplayPolicy =
      error instanceof DOMException && error.name === "NotAllowedError";
    const allSourcesEmpty =
      !resolution.currentSrc &&
      !resolution.src &&
      !resolution.sourceElementSrc;

    console.error(AUDIO_LOG_PREFIX, "play rejected", {
      context,
      currentSrc: resolution.currentSrc || "(empty)",
      src: resolution.src || "(empty)",
      sourceElementSrc: resolution.sourceElementSrc || "(empty)",
      selectedFrom: usedFallback ? "fallback" : resolution.selectedFrom,
      usedFallback,
      url: audio.currentSrc || audioFallbackUrl(resolution),
      readyState: audio.readyState,
      networkState: audio.networkState,
      error,
      isAutoplayPolicy,
    });

    if (showToastOnFailure && !isAutoplayPolicy) {
      onFailure?.(
        allSourcesEmpty
          ? "No audio URL is available."
          : "Unable to play audio. Try again or use the built-in player controls."
      );
    }

    return false;
  }
}

/** Wrap audio.play() with promise handling and structured logging. */
export async function safeAudioPlay(
  audio: HTMLAudioElement | null | undefined,
  context: string,
  options: SafePlayOptions = {}
): Promise<boolean> {
  const { showToastOnFailure = true, onFailure } = options;

  if (!audio) {
    const message = "Audio player is not ready.";
    console.error(AUDIO_LOG_PREFIX, "play failed: no audio element", { context });
    if (showToastOnFailure) onFailure?.(message);
    return false;
  }

  const resolution = resolveAudioSource(audio);
  logSourceResolution(context, resolution);

  if (resolution.resolvedUrl) {
    return attemptAudioPlay(audio, context, resolution, false, options);
  }

  // [Reason] Last-resort path when URL detection is wrong but the element can still play.
  logAudioDiagnostic("play-fallback", {
    context,
    currentSrc: resolution.currentSrc || "(empty)",
    src: resolution.src || "(empty)",
    sourceElementSrc: resolution.sourceElementSrc || "(empty)",
    selectedFrom: "none",
    usedFallback: true,
    message: "No URL resolved from validation; attempting direct audio.play()",
  });

  return attemptAudioPlay(audio, context, resolution, true, options);
}
