import { afterEach, describe, expect, it, vi } from "vitest";
import proxy, { type ProxyEnv } from "../src/index";
import { md5 } from "../../worker/src/md5";

const env: ProxyEnv = {
  LASTFM_API_KEY: "test_api_key",
  LASTFM_SHARED_SECRET: "test_shared_secret",
};

afterEach(() => {
  vi.restoreAllMocks();
});

describe("Last.fm signing proxy", () => {
  it("exposes only the public api_key on /health and never leaks shared_secret", async () => {
    const resp = await proxy.fetch(new Request("https://proxy.example/health"), env);
    expect(resp.status).toBe(200);
    const body = await resp.text();
    expect(JSON.parse(body)).toEqual({ ok: true, api_key: "test_api_key" });
    expect(body).not.toContain("test_shared_secret");
  });

  it("signs auth.getSession with MD5 and returns session_key + username", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = new URL(String(input));
      expect(url.origin).toBe("https://ws.audioscrobbler.com");
      expect(url.searchParams.get("method")).toBe("auth.getSession");
      expect(url.searchParams.get("api_key")).toBe("test_api_key");
      expect(url.searchParams.get("token")).toBe("tok123");
      const expectedSig = md5("api_keytest_api_keymethodauth.getSessiontokentok123test_shared_secret");
      expect(url.searchParams.get("api_sig")).toBe(expectedSig);
      return Response.json({ session: { name: "alice", key: "sk_abc", subscriber: 0 } });
    });

    const resp = await proxy.fetch(
      new Request("https://proxy.example/auth/session", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token: "tok123" }),
      }),
      env
    );

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(resp.status).toBe(200);
    expect(await resp.json()).toEqual({ session_key: "sk_abc", username: "alice" });
  });

  it("signs track.scrobble and returns accepted/ignored indexes", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) => {
      const body = new URLSearchParams(String(init?.body));
      expect(body.get("method")).toBe("track.scrobble");
      expect(body.get("api_key")).toBe("test_api_key");
      expect(body.get("sk")).toBe("sk_abc");
      expect(body.get("artist[0]")).toBe("Artist A");
      expect(body.get("track[0]")).toBe("Track A");
      expect(body.get("artist[1]")).toBe("Artist B");
      expect(body.get("track[1]")).toBe("Track B");
      expect(body.get("api_sig")).toMatch(/^[a-f0-9]{32}$/);
      return Response.json({
        scrobbles: {
          "@attr": { accepted: 1, ignored: 1 },
          scrobble: [
            { ignoredMessage: { code: "0" } },
            { ignoredMessage: { code: "3", "#text": "Timestamp too old" } },
          ],
        },
      });
    });

    const resp = await proxy.fetch(
      new Request("https://proxy.example/scrobble", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          session_key: "sk_abc",
          plays: [
            { artist: "Artist A", track: "Track A", album: "Album", timestamp: 1700000000, duration_ms: 180000 },
            { artist: "Artist B", track: "Track B", timestamp: 1700000001 },
          ],
        }),
      }),
      env
    );

    expect(resp.status).toBe(200);
    expect(await resp.json()).toEqual({
      accepted: 1,
      ignored: 1,
      errors: 0,
      acceptedIndexes: [0],
      failedIndexes: [],
    });
  });

  it("rejects batches over 50 plays and malformed payloads", async () => {
    const tooMany = Array.from({ length: 51 }, (_, i) => ({
      artist: "A",
      track: `T${i}`,
      timestamp: 1700000000 + i,
    }));
    const resp51 = await proxy.fetch(
      new Request("https://proxy.example/scrobble", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ session_key: "sk", plays: tooMany }),
      }),
      env
    );
    expect(resp51.status).toBe(400);

    const badPlay = await proxy.fetch(
      new Request("https://proxy.example/scrobble", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ session_key: "sk", plays: [{ artist: "", track: "T", timestamp: 1 }] }),
      }),
      env
    );
    expect(badPlay.status).toBe(400);
  });

  it("rejects unknown routes and wrong methods", async () => {
    const r1 = await proxy.fetch(new Request("https://proxy.example/unknown"), env);
    expect(r1.status).toBe(404);
    const r2 = await proxy.fetch(new Request("https://proxy.example/scrobble", { method: "GET" }), env);
    expect(r2.status).toBe(404);
  });
});
