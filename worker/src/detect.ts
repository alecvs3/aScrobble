import { historyTrackKey } from "./apple";
import type { AppleTrack, DetectedPlay } from "./env";

export interface DetectionState {
  stationaryIdle?: boolean;
  handledCount?: number;
  position0ElapsedSec?: number;
  alternateHead?: string[];
}

export interface DetectionResult {
  plays: DetectedPlay[];
  newState: DetectionState;
}

function trackKey(track: AppleTrack): string {
  return track.artist && track.name ? historyTrackKey(track.artist, track.name) : track.id;
}

// A catalog song and its library copy can appear side by side in the merged feed.
function distinctVersions(tracks: AppleTrack[]): AppleTrack[] {
  return tracks.filter((track, i) => i === 0 ||
    !!track.library === !!tracks[i - 1].library || trackKey(track) !== trackKey(tracks[i - 1]));
}

export function plausibleBatch(count: number, elapsedSeconds: number): boolean {
  // Allow for a play already in progress and delayed updates from other devices.
  return count <= Math.max(5, 1 + Math.floor(elapsedSeconds / 30));
}

// Apple lists newest first. A missing head can mean the response is stale, so
// require a run of known tracks after any additions. A replay may move to the
// front instead of also appearing at its old position.
function prefixLength(current: string[], previous: string[], elapsed: number): number | null {
  const n = current.indexOf(previous[0]);
  if (n < 0 || !plausibleBatch(n, elapsed)) return null;
  if (n === 0) return 0;
  const matches = (keys: string[]) => keys.slice(0, 5).every((key, i) => current[n + i] === key);
  const moved = new Set(current.slice(0, n));
  return matches(previous) || matches(previous.filter(key => !moved.has(key))) ? n : null;
}

export function detectPlays(
  current: AppleTrack[],
  previous: AppleTrack[],
  elapsedSeconds = 180,
  prevState: DetectionState = {},
): DetectionResult {
  const tracks = distinctVersions(current);
  const keys = tracks.map(trackKey);
  const saved = distinctVersions(previous).map(trackKey);
  const newState = { stationaryIdle: false, handledCount: 1, position0ElapsedSec: 0 };
  let count = saved.length ? prefixLength(keys, saved, elapsedSeconds) : tracks.length;

  if (count === null && prevState.alternateHead) {
    // A changed feed may persist. Accept only additions to that feed that
    // weren't in the saved snapshot, never the changed feed itself.
    const added = prefixLength(keys, prevState.alternateHead, elapsedSeconds);
    if (added && keys.slice(0, added).every(key => !saved.includes(key))) count = added;
  }
  if (count === null) {
    return { plays: [], newState: { ...prevState, alternateHead: keys.slice(0, 12) } };
  }
  if (count === 0) {
    // A -> B -> A can leave the head unchanged with B inserted just below it.
    const tail = saved.length > 1 && keys[1] !== saved[0]
      ? prefixLength(keys.slice(1), saved.slice(1), elapsedSeconds) : null;
    if (tail && plausibleBatch(tail + 1, elapsedSeconds)) {
      return {
        plays: tracks.slice(0, tail + 1).reverse().map(track => ({ track, kind: "top-rebound" })),
        newState: { ...newState, handledCount: (prevState.handledCount ?? 1) + 1 },
      };
    }
    return {
      plays: [],
      newState: { ...newState, stationaryIdle: true, handledCount: prevState.handledCount ?? 1 },
    };
  }
  return {
    plays: tracks.slice(0, count).reverse().map(track => ({
      track, kind: saved.includes(trackKey(track)) ? "repeat" : "new",
    })),
    newState,
  };
}
