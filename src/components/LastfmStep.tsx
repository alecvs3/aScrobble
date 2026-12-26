import { useState } from "react";
import { open } from "@tauri-apps/plugin-shell";
import type { LastfmSession } from "../types";
import {
  lastfmStartAuth,
  lastfmStartProxyAuth,
  lastfmCancelAuth,
  lastfmClearSession,
  listenbrainzSaveToken,
  listenbrainzClearToken,
} from "../lib/tauri";

const DEFAULT_PROXY_URL =
  ((import.meta as unknown as { env?: Record<string, string | undefined> }).env?.VITE_LASTFM_PROXY_URL ?? "").trim();

interface LastfmStepProps {
  existing: LastfmSession | null;
  existingListenbrainzToken: string | null;
  onComplete: () => void;
  onBack: () => void;
}

export function LastfmStep({
  existing,
  existingListenbrainzToken,
  onComplete,
  onBack,
}: LastfmStepProps) {
  const [useLastfm, setUseLastfm] = useState<boolean>(
    existing !== null || !existingListenbrainzToken
  );
  const [useListenBrainz, setUseListenBrainz] = useState<boolean>(
    Boolean(existingListenbrainzToken)
  );

  // Last.fm state
  const [lastfmConnected, setLastfmConnected] = useState<LastfmSession | null>(existing);
  const [proxyUrl, setProxyUrl] = useState(existing?.proxy_url ?? DEFAULT_PROXY_URL);
  const [useCustomKey, setUseCustomKey] = useState(Boolean(existing?.api_key));
  const [apiKey, setApiKey] = useState(existing?.api_key ?? "");
  const [sharedSecret, setSharedSecret] = useState(existing?.shared_secret ?? "");

  // ListenBrainz state
  const [lbToken, setLbToken] = useState(existingListenbrainzToken ?? "");
  const [lbSaved, setLbSaved] = useState<boolean>(Boolean(existingListenbrainzToken));
  const [lbUsername, setLbUsername] = useState<string | null>(null);

  const [busy, setBusy] = useState(false);
  const [lbBusy, setLbBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const canConnectDirect = apiKey.trim().length > 0 && sharedSecret.trim().length > 0;
  const canConnectProxy = proxyUrl.trim().length > 0;
  const hasAnyTarget =
    (useLastfm && Boolean(lastfmConnected)) || (useListenBrainz && lbSaved);

  const handleConnectLastfm = async () => {
    setBusy(true);
    setError(null);
    try {
      const session = useCustomKey
        ? await lastfmStartAuth(apiKey.trim(), sharedSecret.trim())
        : await lastfmStartProxyAuth(proxyUrl.trim());
      setLastfmConnected(session);
    } catch (e) {
      const msg = typeof e === "string" ? e : (e as Error).message;
      setError(msg ?? "Last.fm sign-in failed");
    } finally {
      setBusy(false);
    }
  };

  const handleDisconnectLastfm = async () => {
    setError(null);
    try {
      await lastfmClearSession();
      setLastfmConnected(null);
    } catch (e) {
      setError(`Could not disconnect Last.fm: ${String(e)}`);
    }
  };

  const handleCancel = async () => {
    try {
      await lastfmCancelAuth();
    } catch (error) {
      setError(`Could not cancel Last.fm sign-in: ${String(error)}`);
    }
  };

  const handleSaveListenBrainz = async () => {
    setLbBusy(true);
    setError(null);
    try {
      const username = await listenbrainzSaveToken(lbToken.trim());
      setLbSaved(true);
      setLbUsername(username);
    } catch (e) {
      const msg = typeof e === "string" ? e : (e as Error).message;
      setError(msg ?? "ListenBrainz token validation failed");
    } finally {
      setLbBusy(false);
    }
  };

  const handleClearListenBrainz = async () => {
    setError(null);
    try {
      await listenbrainzClearToken();
      setLbToken("");
      setLbSaved(false);
      setLbUsername(null);
    } catch (e) {
      setError(`Could not remove ListenBrainz token: ${String(e)}`);
    }
  };

  const handleContinue = async () => {
    setError(null);
    if (useListenBrainz && !lbSaved && lbToken.trim().length > 0) {
      setLbBusy(true);
      try {
        const username = await listenbrainzSaveToken(lbToken.trim());
        setLbSaved(true);
        setLbUsername(username);
      } catch (e) {
        const msg = typeof e === "string" ? e : (e as Error).message;
        setError(msg ?? "ListenBrainz token validation failed");
        setLbBusy(false);
        return;
      } finally {
        setLbBusy(false);
      }
    }
    if (!useLastfm && lastfmConnected) {
      try {
        await lastfmClearSession();
      } catch {
        // non-fatal
      }
    }
    if (!useListenBrainz && lbSaved) {
      try {
        await listenbrainzClearToken();
      } catch {
        // non-fatal
      }
    }
    onComplete();
  };

  const openUrl = (url: string) => {
    open(url).catch((err) => setError(`Could not open browser: ${String(err)}`));
  };

  return (
    <div className="step-page card">
      <h2>Choose scrobbling targets</h2>
      <p className="lead">
        Pick where aScrobble should send your Apple Music plays. You can use{" "}
        <strong>Last.fm</strong>, <strong>ListenBrainz</strong>, or{" "}
        <strong>both</strong>.
      </p>

      <div className="form" style={{ gap: 16 }}>
        {/* Target selector toggles */}
        <div className="form-row" style={{ display: "flex", gap: 12, flexWrap: "wrap" }}>
          <label style={{ display: "flex", alignItems: "center", gap: 8, cursor: "pointer" }}>
            <input
              type="checkbox"
              checked={useLastfm}
              onChange={(e) => setUseLastfm(e.target.checked)}
              disabled={busy || lbBusy}
            />
            <span>Last.fm</span>
          </label>
          <label style={{ display: "flex", alignItems: "center", gap: 8, cursor: "pointer" }}>
            <input
              type="checkbox"
              checked={useListenBrainz}
              onChange={(e) => setUseListenBrainz(e.target.checked)}
              disabled={busy || lbBusy}
            />
            <span>ListenBrainz</span>
          </label>
        </div>

        {/* Last.fm section */}
        {useLastfm && (
          <div style={{ border: "1px solid var(--border, #2a2a2d)", borderRadius: 10, padding: 14 }}>
            <h3 style={{ margin: "0 0 8px", fontSize: "1rem" }}>Last.fm</h3>
            {lastfmConnected ? (
              <div className="status status-ok" style={{ marginBottom: 0 }}>
                <span className="status-icon">✓</span>
                <div style={{ flex: 1 }}>
                  <strong>Connected as {lastfmConnected.username}</strong>
                  <div className="meta">
                    {lastfmConnected.proxy_url
                      ? "Using aScrobble auth proxy (no personal API key required)."
                      : "Using your own Last.fm API key."}
                  </div>
                </div>
                <button
                  className="btn btn-secondary"
                  onClick={handleDisconnectLastfm}
                  disabled={busy}
                >
                  Disconnect
                </button>
              </div>
            ) : (
              <>
                {!useCustomKey ? (
                  <div className="form-row">
                    <label>
                      <span>Auth proxy URL</span>
                      <input
                        type="url"
                        spellCheck={false}
                        autoComplete="off"
                        value={proxyUrl}
                        onChange={(e) => setProxyUrl(e.target.value)}
                        placeholder="https://ascrobble-lastfm-proxy.<your-subdomain>.workers.dev"
                        disabled={busy}
                      />
                    </label>
                    <p className="hint" style={{ margin: "6px 0 0" }}>
                      Authorize Last.fm with one click — no Last.fm Pro or personal API key needed.
                    </p>
                  </div>
                ) : (
                  <>
                    <div className="form-row">
                      <label>
                        <div className="label-row">
                          <span>API key</span>
                          <button
                            className="link-btn"
                            onClick={() => openUrl("https://www.last.fm/api/account/create")}
                          >
                            Get one →
                          </button>
                        </div>
                        <input
                          type="text"
                          spellCheck={false}
                          autoComplete="off"
                          value={apiKey}
                          onChange={(e) => setApiKey(e.target.value)}
                          placeholder="32 character hex string"
                          disabled={busy}
                        />
                      </label>
                    </div>
                    <div className="form-row">
                      <label>
                        <span>Shared secret</span>
                        <input
                          type="password"
                          spellCheck={false}
                          autoComplete="off"
                          value={sharedSecret}
                          onChange={(e) => setSharedSecret(e.target.value)}
                          placeholder="32 character hex string"
                          disabled={busy}
                        />
                      </label>
                    </div>
                  </>
                )}

                <div style={{ display: "flex", gap: 10, alignItems: "center", marginTop: 10, flexWrap: "wrap" }}>
                  {busy ? (
                    <button className="btn btn-secondary" onClick={handleCancel}>
                      Cancel
                    </button>
                  ) : (
                    <button
                      className="btn btn-primary"
                      onClick={handleConnectLastfm}
                      disabled={useCustomKey ? !canConnectDirect : !canConnectProxy}
                    >
                      Connect Last.fm
                    </button>
                  )}
                  <button
                    className="link-btn"
                    type="button"
                    onClick={() => setUseCustomKey((v) => !v)}
                    disabled={busy}
                  >
                    {useCustomKey ? "Use auth proxy instead" : "Use my own API key"}
                  </button>
                </div>
              </>
            )}
          </div>
        )}

        {/* ListenBrainz section */}
        {useListenBrainz && (
          <div style={{ border: "1px solid var(--border, #2a2a2d)", borderRadius: 10, padding: 14 }}>
            <h3 style={{ margin: "0 0 8px", fontSize: "1rem" }}>ListenBrainz</h3>
            {lbSaved ? (
              <div className="status status-ok" style={{ marginBottom: 0 }}>
                <span className="status-icon">✓</span>
                <div style={{ flex: 1 }}>
                  <strong>
                    ListenBrainz connected{lbUsername ? ` as ${lbUsername}` : ""}
                  </strong>
                  <div className="meta">User token saved in keychain.</div>
                </div>
                <button
                  className="btn btn-secondary"
                  onClick={handleClearListenBrainz}
                  disabled={lbBusy}
                >
                  Remove
                </button>
              </div>
            ) : (
              <div className="form-row">
                <label>
                  <div className="label-row">
                    <span>User token</span>
                    <button
                      className="link-btn"
                      onClick={() => openUrl("https://listenbrainz.org/profile/")}
                    >
                      Get token →
                    </button>
                  </div>
                  <input
                    type="password"
                    spellCheck={false}
                    autoComplete="off"
                    value={lbToken}
                    onChange={(e) => setLbToken(e.target.value)}
                    placeholder="Paste your ListenBrainz user token"
                    disabled={lbBusy}
                    style={{ fontFamily: "monospace", fontSize: 13 }}
                  />
                </label>
                <div style={{ marginTop: 10 }}>
                  <button
                    className="btn btn-primary"
                    onClick={handleSaveListenBrainz}
                    disabled={lbBusy || lbToken.trim().length === 0}
                  >
                    {lbBusy ? "Validating..." : "Validate & save token"}
                  </button>
                </div>
              </div>
            )}
          </div>
        )}
      </div>

      {!useLastfm && !useListenBrainz && (
        <div className="status status-error">
          <span className="status-icon">!</span>
          <div>Select at least one scrobbling target to continue.</div>
        </div>
      )}

      {error && (
        <div className="status status-error">
          <span className="status-icon">!</span>
          <div>{error}</div>
        </div>
      )}

      <div className="actions">
        <button className="btn" onClick={onBack} disabled={busy || lbBusy}>
          ← Back
        </button>
        <button
          className="btn btn-primary"
          onClick={handleContinue}
          disabled={
            busy ||
            lbBusy ||
            (!hasAnyTarget && !(useListenBrainz && lbToken.trim().length > 0))
          }
        >
          Continue →
        </button>
      </div>

      {busy && (
        <p className="hint">
          Your browser should now be open to Last.fm's authorization page.
          Click "Yes, allow access" — aScrobble will detect the callback
          automatically.
        </p>
      )}
    </div>
  );
}
