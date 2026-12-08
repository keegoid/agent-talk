/**
 * Push to talk at the Mac: hold space to talk, let go to send. Nothing guesses when you are done.
 *
 * Holding a key needs its release, and plain terminals only report presses. Terminals with the kitty
 * keyboard protocol (Ghostty, kitty, WezTerm, foot, recent iTerm2) report releases, so there space is
 * held. Anywhere else space toggles: press to start, press again to send.
 *
 * The mic opens once and stays open while agent-talk runs (macOS shows its mic dot), because opening it
 * on a key press takes about half a second and clips the first word. Audio is only kept while you hold the
 * key, plus PREROLL_MS from just before the press, and only in memory until you let go.
 */
import { writeFileSync } from "node:fs";

export type KeyEvent = { key: "space" | "interrupt" | "other"; kind: "press" | "repeat" | "release" };

/** Kitty keyboard protocol flags: 1 disambiguate, 2 report event types (release), 8 report all keys as escapes. */
const KITTY_FLAGS = 1 | 2 | 8;

/**
 * Key events in a chunk of terminal input. Understands kitty CSI-u (`ESC [ 32 ; 1:3 u` is a space release)
 * and plain bytes (" " is a space press, 0x03 is Ctrl-C). Anything else is "other".
 */
export function parseKeys(chunk: string): KeyEvent[] {
  const out: KeyEvent[] = [];
  let i = 0;
  while (i < chunk.length) {
    if (chunk[i] === "\x1b" && chunk[i + 1] === "[") {
      const m = /^\x1b\[(\d+)(?::\d*)*(?:;(\d*)(?::(\d))?)?(?:;[\d:]*)?u/.exec(chunk.slice(i));
      if (m) {
        const code = Number(m[1]), mods = Number(m[2] || "1") - 1, type = m[3] ?? "1";
        const kind = type === "3" ? "release" : type === "2" ? "repeat" : "press";
        const ctrl = (mods & 4) !== 0;
        out.push({ key: code === 32 && !ctrl ? "space" : ctrl && (code === 99 || code === 100) ? "interrupt" : "other", kind });
        i += m[0].length;
        continue;
      }
      const other = /^\x1b\[[\d;:?<>=]*[A-Za-z~]/.exec(chunk.slice(i)); // arrows, replies: skip whole
      i += other ? other[0].length : 1;
      out.push({ key: "other", kind: "press" });
      continue;
    }
    const c = chunk[i++];
    out.push({ key: c === " " ? "space" : c === "\x03" || c === "\x04" ? "interrupt" : "other", kind: "press" });
  }
  return out;
}

/** A 16 kHz mono 16-bit WAV file from raw little-endian samples. */
export function wavFile(pcm: Uint8Array, rate = 16000): Uint8Array {
  const h = new DataView(new ArrayBuffer(44));
  const s = (o: number, t: string) => [...t].forEach((c, k) => h.setUint8(o + k, c.charCodeAt(0)));
  s(0, "RIFF"); h.setUint32(4, 36 + pcm.length, true); s(8, "WAVE");
  s(12, "fmt "); h.setUint32(16, 16, true); h.setUint16(20, 1, true); h.setUint16(22, 1, true);
  h.setUint32(24, rate, true); h.setUint32(28, rate * 2, true); h.setUint16(32, 2, true); h.setUint16(34, 16, true);
  s(36, "data"); h.setUint32(40, pcm.length, true);
  const out = new Uint8Array(44 + pcm.length);
  out.set(new Uint8Array(h.buffer), 0); out.set(pcm, 44);
  return out;
}

/** Loudest sample, 0..1. Exactly 0 means macOS gave this terminal a muted mic. */
export function peak(pcm: Uint8Array): number {
  const v = new Int16Array(pcm.buffer, pcm.byteOffset, Math.floor(pcm.length / 2));
  let m = 0;
  for (const x of v) { const a = Math.abs(x); if (a > m) m = a; }
  return m / 32768;
}

const RATE = 16000, BYTES_PER_MS = (RATE * 2) / 1000, PREROLL_MS = 300;

/** The always-open mic: hands back what was said between start() and stop(), pre-roll included. */
export function openMic() {
  const rec = Bun.spawn(["rec", "-q", "-t", "raw", "-c", "1", "-r", String(RATE), "-b", "16", "-e", "signed-integer", "-"],
    { stdout: "pipe", stderr: "ignore" });
  const preroll: Uint8Array[] = []; let prerollBytes = 0;
  let taking = null as Uint8Array[] | null;
  void (async () => {
    for await (const chunk of rec.stdout) {
      if (taking) { taking.push(chunk); continue; }
      preroll.push(chunk); prerollBytes += chunk.length;
      while (preroll.length > 1 && prerollBytes - preroll[0]!.length >= PREROLL_MS * BYTES_PER_MS) prerollBytes -= preroll.shift()!.length;
    }
  })();
  return {
    start() { taking = [...preroll]; preroll.length = 0; prerollBytes = 0; },
    /** The take as raw PCM (empty when nothing was being taken). */
    stop(): Uint8Array {
      const parts = taking ?? []; taking = null;
      const pcm = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
      let o = 0; for (const p of parts) { pcm.set(p, o); o += p.length; }
      return pcm.length % 2 ? pcm.subarray(0, pcm.length - 1) : pcm;
    },
    get taking() { return taking !== null; },
    close() { rec.kill("SIGINT"); },
  };
}

export function saveWav(path: string, pcm: Uint8Array) { writeFileSync(path, wavFile(pcm)); }

/**
 * Raw keyboard with key releases where the terminal can report them. Returns whether releases are
 * reported ("hold") or not ("toggle"), and restores the terminal on exit, Ctrl-C included.
 */
export async function openKeys(onKey: (e: KeyEvent) => void): Promise<"hold" | "toggle"> {
  const stdin = process.stdin;
  if (!stdin.isTTY) throw new Error("push to talk needs a terminal (stdin is not a TTY)");
  stdin.setRawMode(true);
  stdin.setEncoding("utf8");
  // Ask whether the kitty protocol is there: a supporting terminal answers ESC [ ? <flags> u.
  const mode = await new Promise<"hold" | "toggle">(resolve => {
    const t = setTimeout(() => { stdin.off("data", probe); resolve("toggle"); }, 300);
    const probe = (d: string) => { if (/\x1b\[\?\d*u/.test(d)) { clearTimeout(t); stdin.off("data", probe); resolve("hold"); } };
    stdin.on("data", probe);
    process.stdout.write("\x1b[?u");
  });
  if (mode === "hold") process.stdout.write(`\x1b[>${KITTY_FLAGS}u`);
  const restore = () => {
    if (mode === "hold") process.stdout.write("\x1b[<u");
    try { stdin.setRawMode(false); } catch {}
  };
  process.on("exit", restore);
  stdin.on("data", (d: string) => { for (const e of parseKeys(d)) onKey(e); });
  stdin.resume();
  return mode;
}
