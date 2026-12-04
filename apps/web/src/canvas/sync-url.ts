/** Where the sync server is: VITE_SYNC_URL, "same-origin" (one deployed service), or :8787 here. */
export function syncUrl(): string {
  const configured = import.meta.env.VITE_SYNC_URL as string | undefined;
  const scheme = location.protocol === "https:" ? "wss" : "ws";
  if (configured === "same-origin") return `${scheme}://${location.host}`;
  return configured ?? `${scheme}://${location.hostname}:8787`;
}

/** The same server over HTTP (share links, ICE servers, hosted AI). */
export function syncHttpUrl(): string {
  return syncUrl().replace(/^ws/, "http").replace(/\/$/, "");
}
