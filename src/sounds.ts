import { invoke } from "@tauri-apps/api/core";
import finishSounds from "./finishSounds.json";

/** The sounds that can play when Claude in a tab finishes: mirrors `settings::FinishSound`. */
export const FINISH_SOUNDS = ["off", "chime", "bell", "pop"] as const;
export type FinishSound = (typeof FINISH_SOUNDS)[number];

/** A sound that plays. */
export type Sound = Exclude<FinishSound, "off">;

/** Whether `value` is a finish sound this version knows. */
export function isFinishSound(value: unknown): value is FinishSound {
  return (FINISH_SOUNDS as readonly unknown[]).includes(value);
}

/** A tone: its frequency (Hz), when it starts and how long it rings (s, above 0), and its loudness (0 to 1). */
type Tone = { freq: number; at: number; length: number; gain: number; wave?: "sine" | "triangle" };

/**
 * Each sound as tones, made with Web Audio here and as a WAV by the backend on
 * macOS (src-tauri/src/sound.rs reads the same file), so no sound files ship with
 * the app. `quiet` is the loudness each tone starts and ends at, and `attack` how
 * long it takes to reach its own (s).
 */
const SHAPE = finishSounds as { quiet: number; attack: number; sounds: Record<Sound, Tone[]> };
const SOUNDS = SHAPE.sounds;

/**
 * How long a context gets to start running before it is replaced (ms). Outputs
 * can be slow to start (Bluetooth after wake, GStreamer's first start on Linux),
 * and tones scheduled on a context still play once it runs, so this is generous.
 */
const START_WAIT_MS = 3000;

/**
 * Whether the backend plays the sounds (on macOS, where WebKit's Web Audio can go
 * silent after some time while saying it runs), asked of it once, by the first sound,
 * key or click; again if it could not answer.
 */
let native: Promise<boolean> | null = null;
/** True once the backend said it plays the sounds, so priming Web Audio is no use. */
let backendPlays = false;

/** Asks the backend whether it plays the sounds, once it answers; until then it does not. */
function nativeSounds(): Promise<boolean> {
  native ??= invoke("sound_native").then(
    (answer) => (backendPlays = answer === true),
    (err) => {
      console.warn("misag: could not ask the backend whether it plays sounds, so the webview plays this one", err);
      native = null;
      return false;
    },
  );
  return native;
}

/** The one audio context for the page, or null until a sound or a key makes one. */
let context: AudioContext | null = null;

/**
 * Whether the context cannot play now: closed, or "interrupted", a state only
 * WebKit has (such as after sleep or a change of output device). WebKit may end
 * an interruption on its own, so only a closed context is dropped as it happens;
 * an interrupted one is replaced when a sound or a key needs it.
 */
function stopped(ctx: AudioContext): boolean {
  const state: string = ctx.state;
  return state === "closed" || state === "interrupted";
}

/**
 * When a running context's clock was last read: its time (s) and the page's monotonic
 * clock (`performance.now()`, ms), which, like the audio clock, does not run while the
 * system sleeps, so a sleep does not look like a stopped clock.
 */
let mark: { ctx: AudioContext; time: number; at: number } | null = null;

/** How long the monotonic clock must run before a slow audio clock counts as stopped (ms). */
const STALL_MS = 1000;
/** The audio clock counts as stopped when it ran less than this share of the monotonic clock's time. */
const MIN_CLOCK_RATE = 0.5;

/**
 * Whether the context says it runs but, since its clock was last read (at least
 * `STALL_MS` ago), the clock ran less than half as fast as the monotonic clock, as
 * WebKit on macOS can leave it after a while, silent and never closed.
 */
function stalled(ctx: AudioContext): boolean {
  if (ctx.state !== "running" || mark?.ctx !== ctx) return false;
  const elapsed = performance.now() - mark.at;
  if (elapsed < STALL_MS) return false;
  return ctx.currentTime - mark.time < (elapsed / 1000) * MIN_CLOCK_RATE;
}

/** Reads the clock of a running context, for `stalled` to compare later. */
function remember(ctx: AudioContext) {
  if (ctx.state === "running") mark = { ctx, time: ctx.currentTime, at: performance.now() };
}

/** A new audio context, which stops being the page's context once it closes, so the next sound makes another. */
function makeContext(): AudioContext {
  const ctx = new AudioContext();
  ctx.addEventListener?.("statechange", () => {
    if (context === ctx && ctx.state === "closed") context = null;
    // Its clock stood still while it did not run, which is no stall: it is read afresh once it runs.
    if (mark?.ctx === ctx && ctx.state !== "running") mark = null;
  });
  return ctx;
}

/** The audio context, made on first use and again if the old one closed. */
function audio(): AudioContext {
  if (context?.state === "closed") retire(context);
  if (!context) context = makeContext();
  return context;
}

/** Lets go of the context: it stops being the page's, and is closed, which cancels the tones scheduled on it. */
function retire(ctx: AudioContext) {
  if (context === ctx) context = null;
  if (mark?.ctx === ctx) mark = null;
  if (ctx.state === "closed") return;
  const failed = (err: unknown) => console.warn("misag: could not close the old sound output", err);
  try {
    ctx.close().catch(failed);
  } catch (err) {
    failed(err);
  }
}

/** Whether a context started, and the error its resume gave, if any. */
type Start = { running: boolean; err?: unknown };

/**
 * Resumes the context and says whether it runs within `START_WAIT_MS`; on macOS a
 * context may stay suspended with a resume that never settles. A resume that
 * settles while the context is not running counts as not started.
 */
function started(ctx: AudioContext): Promise<Start> {
  if (ctx.state === "running") return Promise.resolve({ running: true });
  if (stopped(ctx)) return Promise.resolve({ running: false });
  return new Promise((resolve) => {
    let settled = false;
    const done = (result: Start) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      ctx.removeEventListener?.("statechange", changed);
      resolve(result);
    };
    const changed = () => {
      if (ctx.state === "running") done({ running: true });
      else if (stopped(ctx)) done({ running: false });
    };
    const timer = setTimeout(() => done({ running: false }), START_WAIT_MS);
    ctx.addEventListener?.("statechange", changed);
    try {
      ctx.resume().then(
        () => done({ running: ctx.state === "running" }),
        (err) => done({ running: false, err }),
      );
    } catch (err) {
      done({ running: false, err });
    }
  });
}

/** Schedules the sound's tones on the context's clock, which plays them once it runs. */
function schedule(ctx: AudioContext, name: Sound) {
  const now = ctx.currentTime;
  for (const tone of SOUNDS[name]) {
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = tone.wave ?? "sine";
    osc.frequency.value = tone.freq;
    const start = now + tone.at;
    gain.gain.setValueAtTime(SHAPE.quiet, start);
    gain.gain.exponentialRampToValueAtTime(tone.gain, start + SHAPE.attack);
    gain.gain.exponentialRampToValueAtTime(SHAPE.quiet, start + tone.length);
    osc.connect(gain).connect(ctx.destination);
    osc.start(start);
    osc.stop(start + tone.length);
  }
}

/**
 * The context to use in place of `old`: the page's, if another sound already
 * replaced `old`, or else a new one, after `old` is closed (cancelling its tones).
 * `why` ends the warning "the sound output …" (by default, the state `old` was in).
 */
function replacement(old: AudioContext, waited: number, why = `was ${old.state}`): AudioContext {
  if (context && context !== old && !stopped(context)) return context;
  console.warn(`misag: the sound output ${why}${waited ? ` after ${waited} ms` : ""}, so a new one is started`);
  retire(old);
  return audio();
}

/** The message for an error, or a string for anything else. */
function text(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Plays the sound, resolving once it runs; throws why it cannot. */
async function play(name: Sound): Promise<void> {
  const ctx = audio();
  let start: Start = { running: false };
  let waited = 0;
  const still = stalled(ctx);
  if (!still && !stopped(ctx)) {
    schedule(ctx, name);
    const since = Date.now();
    start = await started(ctx);
    if (start.running) return remember(ctx);
    waited = Date.now() - since;
  }
  const oldState = still ? "running with its clock stopped" : ctx.state;
  const fresh = replacement(ctx, waited, still ? "clock stopped while running" : undefined);
  schedule(fresh, name);
  const again = await started(fresh);
  if (again.running) return remember(fresh);
  const freshState = fresh.state;
  // Its tones would otherwise play whenever it starts, long after the notice.
  retire(fresh);
  const cause = again.err ?? start.err;
  const detail = cause === undefined ? "" : `: ${text(cause)}`;
  throw new Error(`the sound output did not start (the old one was ${oldState}, the new one ${freshState})${detail}`, { cause });
}

/**
 * Makes the audio context and resumes it, replacing one that is closed,
 * interrupted, or running with its clock stopped (see `stalled`). Called on a key
 * or click: WebKitGTK keeps a context started without one suspended, so a sound
 * played later from a timer would not be heard. (On macOS wry lets audio play
 * without one, so this matters mostly on Linux.) Does nothing once the backend
 * said it plays the sounds.
 */
export function primeAudio() {
  // Asked now so that, where the backend plays the sounds, later keys stop priming.
  void nativeSounds();
  if (backendPlays) return;
  try {
    let ctx = audio();
    if (stopped(ctx) || stalled(ctx)) {
      retire(ctx);
      ctx = audio();
    }
    const started = ctx;
    // Only a first reading: a key pressed every moment would otherwise keep a stopped clock from showing.
    const read = () => {
      if (mark?.ctx !== started) remember(started);
    };
    read();
    started.resume().then(read, (err) => console.warn("misag: could not start the sound output", err));
  } catch (err) {
    // playSound reports it too, when a sound is due.
    console.warn("misag: could not prepare the sound output", err);
  }
}

/**
 * Plays the sound. On macOS the backend plays it (see `sound_play`): resolves true
 * once it has played; if it cannot, calls `onFail` with why and resolves false. The
 * next sound tries the backend again.
 *
 * Elsewhere its tones are scheduled on the audio context at once and play when
 * it runs. A context that is closed, interrupted or running with its clock
 * stopped, or still not running after `START_WAIT_MS`, is closed and replaced by
 * a new one, so a sound may be up to that late; if the new one does not run
 * within as long either, or Web Audio is missing or fails, calls `onFail` once
 * with why and plays nothing. Resolves true once the sound is scheduled on a
 * running context.
 *
 * Never rejects, so callers need not wait on it.
 */
export async function playSound(name: Sound, onFail: (err: unknown) => void): Promise<boolean> {
  let failure: unknown;
  try {
    if (await nativeSounds()) await invoke("sound_play", { sound: name });
    else await play(name);
    return true;
  } catch (err) {
    failure = err;
  }
  try {
    onFail(failure);
  } catch (err) {
    console.error("misag: could not report a sound that did not play", err);
  }
  return false;
}
