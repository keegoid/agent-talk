import { afterAll, expect, test } from "bun:test";
import { WORK } from "./talk.ts";
import { PERSONA } from "./config.ts";
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { authorized, certs, demuxerFor, holdsKey, keyProof, magicDnsOrigin, phoneArgs, sameOrigin, serveState, tailnetMode, tailnetOrigin, token } from "./phone.ts";

// The filter strips the loaded persona's own name, so the labels use it: a machine with a persona file must pass too.
const NAME = PERSONA.name, HALF = Math.ceil(NAME.length / 2);

const req = (h: Record<string, string>) => new Request("https://192.168.1.50:8443/turn", { method: "POST", headers: h });

test("only the exact token is accepted", () => {
  expect(authorized(req({ authorization: "Bearer s3cret-token" }), "s3cret-token")).toBe(true);
  expect(authorized(req({ authorization: "Bearer s3cret-tokeX" }), "s3cret-token")).toBe(false);
  expect(authorized(req({ authorization: "Bearer s3cret" }), "s3cret-token")).toBe(false);
  expect(authorized(req({}), "s3cret-token")).toBe(false);
});

test("cross-site requests are refused, same-origin and no-origin pass", () => {
  expect(sameOrigin(req({ host: "192.168.1.50:8443", origin: "https://192.168.1.50:8443" }))).toBe(true);
  expect(sameOrigin(req({ host: "192.168.1.50:8443" }))).toBe(true);
  expect(sameOrigin(req({ host: "192.168.1.50:8443", origin: "https://evil.example" }))).toBe(false);
  expect(sameOrigin(req({ host: "192.168.1.50:8443", "sec-fetch-site": "cross-site" }))).toBe(false);
});

test("only phone recording containers reach ffmpeg", () => {
  expect(demuxerFor(new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 0, 0, 0, 0]))).toBe("matroska");
  expect(demuxerFor(new TextEncoder().encode("OggS\0\0\0\0"))).toBe("ogg");
  expect(demuxerFor(new TextEncoder().encode("\0\0\0\x18ftypmp42"))).toBe("mp4");
  expect(demuxerFor(new TextEncoder().encode("#EXTM3U\nfile:///etc/passwd"))).toBeNull();
  expect(demuxerFor(new TextEncoder().encode("ffconcat version 1.0"))).toBeNull();
});

test("the CA signs our LAN cert but cannot vouch for a real website; secrets are owner-only", () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-talk-test-"));
  const c = certs(["192.168.1.50"], dir);
  const ok = Bun.spawnSync(["openssl", "verify", "-CAfile", c.caPem, c.crt]);
  expect(ok.exitCode).toBe(0);

  // Forge a cert for a public site with the same CA key: name constraints must reject it.
  writeFileSync(join(dir, "evil.ext"), "subjectAltName=DNS:www.google.com,IP:142.250.72.4\n");
  const run = (a: string[]) => Bun.spawnSync(a, { cwd: dir });
  run(["openssl", "req", "-new", "-newkey", "rsa:2048", "-nodes", "-keyout", "evil.key", "-out", "evil.csr", "-subj", "/CN=www.google.com"]);
  run(["openssl", "x509", "-req", "-in", "evil.csr", "-CA", "ca.pem", "-CAkey", "ca.key", "-days", "30", "-extfile", "evil.ext", "-set_serial", "7", "-out", "evil.crt"]);
  const evil = Bun.spawnSync(["openssl", "verify", "-CAfile", c.caPem, join(dir, "evil.crt")]);
  expect(evil.exitCode).not.toBe(0);
  expect(evil.stderr.toString() + evil.stdout.toString()).toMatch(/subtree violation|name constraint/i);

  expect(statSync(dir).mode & 0o777).toBe(0o700);
  expect(statSync(join(dir, "ca.key")).mode & 0o077).toBe(0);
  token(dir);
  expect(statSync(join(dir, "token")).mode & 0o777).toBe(0o600);
  rmSync(dir, { recursive: true, force: true });
});

// bun test does not fire process "exit", so remove the scratch dir talk.ts made on import.
afterAll(() => rmSync(WORK, { recursive: true, force: true }));

test("speech skips code and the identity line, speaks the 🗣️ line without its label, and streams sentence by sentence", () => {
  const { speechFilter } = require("./talk.ts");
  const f = speechFilter();
  const said: string[] = [];
  for (const d of [`**${NAME} on Hermes here.** `, "There are seventeen files in that repo. ", "Here's the list:\n```\na.ts\nb.ts", "\n```\n", "Want me to clean it up? ", `\n\n🗣️ ${NAME}: Seventeen files, mostly noise.`])
    said.push(...f.push(d));
  said.push(...f.flush());
  expect(said).toEqual(["There are seventeen files in that repo.", "Here's the list: It is on your screen.", "Want me to clean it up?", "Seventeen files, mostly noise."]);
  expect(f.text).toContain(`🗣️ ${NAME}:`);
});

test("a 🗣️ label split across deltas is dropped whole, never half spoken", () => {
  const { speechFilter } = require("./talk.ts");
  const f = speechFilter();
  const said: string[] = [];
  for (const d of ["Seventeen files in that repo. ", `\n🗣️ ${NAME} on`, " Codex: Mostly noise, ", "nothing to fix. "]) said.push(...f.push(d));
  said.push(...f.flush());
  expect(said).toEqual(["Seventeen files in that repo.", "Mostly noise, nothing to fix."]);
});

test("an indented 🗣️ line and a punctuated persona name are unmarked without losing words", () => {
  const { speechFilter, unmarkSpoken } = require("./talk.ts");
  const f = speechFilter();
  const said: string[] = [];
  for (const d of ["Everything is finished now.\n  ", `🗣️ ${NAME.slice(0, HALF)}`, `${NAME.slice(HALF)} on Codex`, ": Nothing", " left to do. "]) said.push(...f.push(d));
  said.push(...f.flush());
  expect(said).toEqual(["Everything is finished now.", "Nothing left to do."]);
  expect(unmarkSpoken("x\n🗣️ Chapter 2: Go.")).toBe("x\nChapter 2: Go.");
});

test("a line-opening 🗣️ keeps a label that is not the persona's name", () => {
  const { speechFilter } = require("./talk.ts");
  const f = speechFilter();
  expect([...f.push("🗣️ Chapter 2: Getting Started. "), ...f.flush()]).toEqual(["Chapter 2: Getting Started."]);
});

test("an inline 🗣️ keeps the words after it", () => {
  const { speechFilter } = require("./talk.ts");
  const f = speechFilter();
  const said = [...f.push("Read 🗣️ Chapter 2: Getting Started. "), ...f.flush()];
  expect(said.map(s => s.replace(/\p{Extended_Pictographic}\uFE0F?\s*/gu, ""))).toEqual(["Read Chapter 2: Getting Started."]);
});

test("the speech queue speaks a whole reply in one call once it is complete, keeping cues in order", async () => {
  const { speechQueue } = require("./talk.ts");
  const calls: string[] = [];
  const q = speechQueue(async (t: string) => { calls.push(t); }, (c: any) => calls.push(`[cue ${c.text}]`));
  q.push({ text: "You sound like you're holding your breath, Sam." });
  q.push({ text: "Stop sweating the gain." });
  q.push({ text: "Just talk." });
  await Bun.sleep(10);
  expect(calls).toEqual([]);                                          // nothing spoken while the reply is still coming
  await q.drain();
  expect(calls).toEqual(["You sound like you're holding your breath, Sam. Stop sweating the gain. Just talk."]);
  q.push({ text: "Done." }); q.push({ text: "x", cue: "/c.wav" }); q.push({ text: "After." });
  await Bun.sleep(10);
  expect(calls.slice(1)).toEqual(["Done.", "[cue x]"]);               // a cue plays at once, after the text before it
  await q.drain();
  expect(calls.slice(1)).toEqual(["Done.", "[cue x]", "After."]);
});

test("a cue on an idle queue never wedges it: later speech still plays and drain finishes", async () => {
  const { speechQueue } = require("./talk.ts");
  const calls: string[] = [];
  const q = speechQueue(async (t: string) => { calls.push(t); }, (c: any) => calls.push(`[cue ${c.text}]`));
  q.push({ text: "One sec.", cue: "/busy.wav" });
  await Bun.sleep(5);
  q.push({ text: "Your working directory is your home folder." });
  const done = await Promise.race([q.drain().then(() => "drained"), Bun.sleep(1000).then(() => "stuck")]);
  expect(done).toBe("drained");
  expect(calls).toEqual(["[cue One sec.]", "Your working directory is your home folder."]);
});

test("Tailnet mode requires HTTPS on a Tailscale host and preserves origin checks", () => {
  const origin = tailnetOrigin("https://mac.example.ts.net");
  expect(origin).toBe("https://mac.example.ts.net");
  for (const bad of ["http://mac.example.ts.net", "https://mac.example.ts.net:8443",
    "https://mac.example.ts.net.attacker.test", "https://mac.example.ts.net/path",
    "https://user@mac.example.ts.net", "https://mac.example.ts.net/#key",
    // URL parsing would normalize these away, so they must be refused on the raw text.
    "https://mac.example.ts.net:443", "https://mac.example.ts.net/x/..", "https://mac.example.ts.net/.",
    "HTTPS://Mac.Example.ts.net", " https://mac.example.ts.net", "https://mac.example.ts.net?x=1"]) {
    expect(() => tailnetOrigin(bad)).toThrow();
  }
  expect(tailnetOrigin("https://mac.example.ts.net/")).toBe(origin);
  // Unset means LAN mode; set but empty or malformed must stop startup, never fall back to listening on the LAN.
  expect(tailnetMode(undefined)).toBeUndefined();
  expect(() => tailnetMode("")).toThrow();
  expect(() => tailnetMode("   ")).toThrow();
  expect(tailnetMode("https://mac.example.ts.net")).toBe(origin);
  expect(sameOrigin(req({ host: "127.0.0.1:8444", origin }), origin)).toBe(true);
  expect(sameOrigin(req({ host: "127.0.0.1:8444", origin: "https://untrusted.example" }), origin)).toBe(false);
  expect(sameOrigin(req({ origin, "sec-fetch-site": "cross-site" }), origin)).toBe(false);
});

test("--tailnet takes the MagicDNS name however it is pasted, and still refuses anything that is not one", () => {
  const origin = "https://mac.example.ts.net";
  for (const ok of ["mac.example.ts.net", "Mac.Example.ts.net", "mac.example.ts.net.", "https://mac.example.ts.net/", " mac.example.ts.net "]) {
    expect(magicDnsOrigin(ok)).toBe(origin);
  }
  for (const bad of ["mac", "mac.example.com", "mac.example.ts.net:443", "mac.example.ts.net/x", "http://mac.example.ts.net",
    "mac.example.ts.net.attacker.test", "user@mac.example.ts.net", ""]) {
    expect(() => magicDnsOrigin(bad)).toThrow();
  }
});

test("phone options: --tailnet picks port 8444, must name this Mac, and wins over the variable; the variable alone is unchanged", () => {
  const here = () => "mac.example.ts.net.";
  const never = () => { throw new Error("should not detect"); };
  expect(phoneArgs([], {}, never)).toEqual({ origin: undefined, port: 8443, setup: false, link: false, manageServe: false });
  expect(phoneArgs(["--tailnet", "Mac.Example.ts.net"], {}, here)).toEqual({ origin: "https://mac.example.ts.net", port: 8444, setup: false, link: false, manageServe: true });
  expect(phoneArgs(["--tailnet", "--link"], {}, here)).toEqual({ origin: "https://mac.example.ts.net", port: 8444, setup: false, link: true, manageServe: true });
  expect(phoneArgs(["--tailnet", "mac.example.ts.net"], { AGENT_TALK_TAILNET_ORIGIN: "https://other.example.ts.net", AGENT_TALK_PHONE_PORT: "9000" }, here).port).toBe(9000);
  expect(() => phoneArgs(["--tailnet", "other.example.ts.net"], {}, here)).toThrow(/not this Mac/);
  expect(() => phoneArgs(["--tailnet", "nope"], {}, here)).toThrow();
  // The variable alone: same origin check, old default port, and Serve is never touched.
  expect(phoneArgs([], { AGENT_TALK_TAILNET_ORIGIN: "https://mac.example.ts.net" }, never)).toEqual({ origin: "https://mac.example.ts.net", port: 8443, setup: false, link: false, manageServe: false });
  expect(() => phoneArgs([], { AGENT_TALK_TAILNET_ORIGIN: "" }, never)).toThrow();   // set but empty still never falls back to the LAN
});

test("Tailscale Serve is set up only when free, reused when it already points at us, and never over Funnel or someone else", () => {
  const origin = "https://mac.example.ts.net", key = "mac.example.ts.net:443";
  expect(serveState({}, origin, 8444)).toBe("missing");
  expect(serveState({ Web: { [key]: { Handlers: { "/": { Proxy: "http://127.0.0.1:8444" } } } } }, origin, 8444)).toBe("ok");
  expect(serveState({ Web: { [key]: { Handlers: { "/": { Proxy: "http://127.0.0.1:3000" } } } } }, origin, 8444)).toHaveProperty("conflict");
  expect(serveState({ Web: { [key]: { Handlers: { "/api": { Proxy: "http://127.0.0.1:8444" } } } } }, origin, 8444)).toHaveProperty("conflict");
  expect(serveState({ Web: { [key]: { Handlers: { "/": { Proxy: "http://127.0.0.1:8444" }, "/admin": { Proxy: "http://127.0.0.1:9000" } } } } }, origin, 8444)).toHaveProperty("conflict");
  expect(serveState({ AllowFunnel: { "mac.example.ts.net:8443": true }, Web: { [key]: { Handlers: { "/": { Proxy: "http://127.0.0.1:8444" } } }, "mac.example.ts.net:8443": { Handlers: { "/": { Proxy: "http://127.0.0.1:8444" } } } } }, origin, 8444)).toHaveProperty("conflict");
  expect(serveState({ AllowFunnel: { [key]: true }, Web: { [key]: { Handlers: { "/": { Proxy: "http://127.0.0.1:8444" } } } } }, origin, 8444)).toHaveProperty("conflict");
});

test("--link trusts only a server that proves it holds the key, without the key being sent", async () => {
  const secret = "s3cret-token";
  const seen: string[] = [];
  const real = Bun.serve({ port: 0, hostname: "127.0.0.1", async fetch(r) { const n = await r.text(); seen.push(n); return new Response(keyProof(secret, n)); } });
  const fake = Bun.serve({ port: 0, hostname: "127.0.0.1", async fetch(r) { seen.push(await r.text()); return new Response("<meta name=generator content=agent-talk>"); } });
  const wide = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("é".repeat(64)) });   // 64 chars, 128 bytes
  const moved = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => Response.redirect("http://127.0.0.1:1/", 302) });
  try {
    expect(await holdsKey(`http://127.0.0.1:${real.port}/whoami`, secret)).toBe(true);
    expect(await holdsKey(`http://127.0.0.1:${real.port}/whoami`, "other-token")).toBe(false);
    expect(await holdsKey(`http://127.0.0.1:${fake.port}/whoami`, secret)).toBe(false);
    expect(await holdsKey(`http://127.0.0.1:${moved.port}/whoami`, secret)).toBe(false);
    expect(await holdsKey(`http://127.0.0.1:${wide.port}/whoami`, secret)).toBe(false);
    expect(await holdsKey("http://127.0.0.1:1/whoami", secret)).toBe(false);   // nothing listening
    expect(seen.some(b => b.includes(secret))).toBe(false);
    expect(new Set(seen).size).toBe(seen.length);   // a fresh nonce every time
  } finally { real.stop(true); fake.stop(true); wide.stop(true); moved.stop(true); }
});
