export interface RecordingLink {
  pairId: string;
  /** Where to start playing, in seconds from the recording's start. */
  timeSec?: number;
}

/**
 * A recording link from the URL hash: `#<pairId>`, optionally with a start
 * offset as `#<pairId>&t=<seconds>` (as other apps, such as IWasThere, link to
 * a moment in a recording). The hash survives the login redirect, so the link
 * still works when the viewer asks to sign in first.
 */
export function parseRecordingHash(hash: string): RecordingLink | null {
  const text = hash.startsWith("#") ? hash.slice(1) : hash;
  const [rawId, ...rest] = text.split("&");
  let pairId: string;
  try {
    pairId = decodeURIComponent(rawId).trim();
  } catch {
    return null;
  }
  if (!pairId) return null;

  const params = new URLSearchParams(rest.join("&"));
  const t = params.get("t");
  const timeSec = t !== null && /^\d+(\.\d+)?$/.test(t) ? Number(t) : undefined;
  return timeSec === undefined ? { pairId } : { pairId, timeSec };
}
