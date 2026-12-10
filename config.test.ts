import { expect, test, afterEach } from "bun:test";
import { ADULT_PRESETS, DEFAULT_PRESET, PRESETS, personalityText, presetText } from "./config.ts";
import { DESCRIPTIONS, plistXml, previewText, printable } from "./setup.ts";
import { systemFor } from "./brain.ts";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ada = { name: "Ada", user: "Sam", adult: false };

test("the shipped personalities: the default first, each described in the picker, placeholders filled in", () => {
  expect(DEFAULT_PRESET).toBe("blackmarket");
  expect(PRESETS[0]).toBe(DEFAULT_PRESET);
  expect(PRESETS).toEqual(expect.arrayContaining(["companion", "blackmarket", "teacher", "unfiltered"]));
  for (const p of PRESETS) {
    expect(DESCRIPTIONS[p]).toBeTruthy();
    if (ADULT_PRESETS.has(p)) continue;
    const text = presetText(p, ada);
    expect(text).toContain("Ada");
    expect(text).not.toMatch(/\{name\}|\{user\}/);
  }
});

test("the adults-only personality needs an explicit adult flag", () => {
  expect(() => presetText("unfiltered", ada)).toThrow(/adults-only/);
  expect(presetText("unfiltered", { ...ada, adult: true })).toContain("Sam");
});

test("a persona's personality may name a preset, or be its own text", () => {
  const base = { ...ada, voice: "v", catchphrase: "", codeDirs: [], workNotes: "" };
  expect(personalityText({ ...base, personality: "teacher" })).toContain("calm, patient");
  expect(personalityText({ ...base, personality: "You are Ada, a pirate." })).toBe("You are Ada, a pirate.");
});

test("a name with replacement tokens stays literal", () => {
  expect(presetText("companion", { name: "A$&B", user: "S$'", adult: false })).toContain("You are A$&B:");
});

test("placeholders are filled in one pass, so a name containing {user} stays literal", () => {
  expect(presetText("companion", { name: "{user}bot", user: "Sam", adult: false })).toContain("You are {user}bot:");
});

test("setup's LaunchAgent is a valid plist, with odd characters in arguments escaped", () => {
  const dir = mkdtempSync(join(tmpdir(), "at-plist-")), f = join(dir, "a.plist");
  try {
    writeFileSync(f, plistXml("com.agent-talk.test", ["/x/serve", "--kwargs", '{"a":1}', "a&b<c>"], "/tmp/x.log"));
    expect(Bun.spawnSync(["plutil", "-lint", f]).exitCode).toBe(0);
    const json = JSON.parse(Bun.spawnSync(["plutil", "-convert", "json", "-o", "-", f]).stdout.toString());
    expect(json.ProgramArguments).toEqual(["/x/serve", "--kwargs", '{"a":1}', "a&b<c>"]);
    expect(json.KeepAlive).toBe(true);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("the live prompt, which the setup preview also uses, tells the model not to gender itself", () => {
  for (const p of PRESETS) {
    const sys = systemFor({ name: "Ada", user: "Sam", voice: "fig_warm_deadpan", personality: p, adult: true, catchphrase: "", codeDirs: [], workNotes: "" });
    expect(sys).toContain("You are talking out loud with Sam");
    expect(sys).toMatch(/never call yourself a guy, girl, man, woman/);
    expect(sys.startsWith(presetText(p, { name: "Ada", user: "Sam", adult: true }))).toBe(true); // the preset it was asked for
  }
});

const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

test("the preview asks the brain with the chosen preset's live prompt, and refuses an empty reply", async () => {
  let system = "";
  const sse = (s: string) => new Response(s ? `data: ${JSON.stringify({ choices: [{ delta: { content: s } }] })}\n\ndata: [DONE]\n\n` : "data: [DONE]\n\n");
  let reply = "I'm Ada. Still running.";
  globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
    if (String(url).endsWith("/v1/models")) return Response.json({ data: [{ id: "qwen" }] });
    system = JSON.parse(String(init?.body)).messages[0].content;
    return sse(reply);
  }) as typeof fetch;
  expect(await previewText("teacher", "Ada", "Sam", "v", false)).toBe("I'm Ada. Still running.");
  expect(system.startsWith(presetText("teacher", { name: "Ada", user: "Sam", adult: false }))).toBe(true);
  reply = "";
  await expect(previewText("companion", "Ada", "Sam", "v", false)).rejects.toThrow("empty reply");
});

test("model text is printed without terminal control sequences", () => {
  expect(printable("hi\u001b[2J\u001b]0;x\u0007 there\u009b")).toBe("hi [2J ]0;x  there ");
});

test("setup imports nothing that traps Ctrl-C: a JS SIGINT handler cannot run while prompt() blocks", () => {
  const r = Bun.spawnSync([process.execPath, "-e", 'await import("./setup.ts"); console.log(process.listenerCount("SIGINT"))'], { cwd: import.meta.dir, env: { ...process.env, AGENT_TALK_HOME: "/nonexistent-agent-talk" } });
  expect(r.stdout.toString().trim().split("\n").at(-1)).toBe("0");
});

test("the startup persona line names the persona and the personality it picked", () => {
  const { personaLine } = require("./config.ts");
  const base = { name: "Ada", user: "Sam", voice: "v", adult: true, catchphrase: "", codeDirs: [], workNotes: "" };
  expect(personaLine({ ...base, personality: "teacher" })).toBe("persona: Ada · teacher");
  const cfg = { agent: { personalities: { my_persona: "You are Fig." } } };
  expect(personaLine({ ...base, personality: { hermes: "my_persona" } }, cfg)).toBe("persona: Ada · my_persona (from Hermes)");
  expect(personaLine({ ...base, personality: { hermes: "gone" } }, cfg)).toBe('persona: Ada · blackmarket (Hermes has no "gone")');
  expect(personaLine({ ...base, personality: "You are terse and kind." })).toBe("persona: Ada · custom personality");
});

test("a Hermes personality the machine lacks falls back to the default preset instead of crashing", () => {
  const { personalityText, presetText, DEFAULT_PRESET } = require("./config.ts");
  const p = { name: "Ada", user: "Sam", voice: "v", adult: false, catchphrase: "", codeDirs: [], workNotes: "", personality: { hermes: "no_such_personality_zz" } };
  expect(personalityText(p)).toBe(presetText(DEFAULT_PRESET, p));
});

test("the Hermes note shows only when Work mode would speak as a different personality", () => {
  const { hermesMismatch } = require("./config.ts");
  const base = { name: "Ada", user: "Sam", voice: "v", adult: false, catchphrase: "", codeDirs: [], workNotes: "" };
  const cfg = { display: { personality: "my_persona" } };
  expect(hermesMismatch({ ...base, personality: { hermes: "my_persona" } }, cfg)).toBeNull();
  expect(hermesMismatch({ ...base, personality: "teacher" }, cfg)).toContain('"my_persona"');
  expect(hermesMismatch({ ...base, personality: "teacher" }, { display: { personality: "none" } })).toBeNull();
  expect(hermesMismatch({ ...base, personality: "teacher" }, null)).toBeNull();
});

test("a profile's persona.json names its own state folder, and AGENT_TALK_HOME still wins", () => {
  const { mkdtempSync, rmSync, writeFileSync } = require("node:fs");
  const { tmpdir } = require("node:os");
  const { join } = require("node:path");
  const dir = mkdtempSync(join(tmpdir(), "agent-talk-profile-"));
  try {
    writeFileSync(join(dir, "persona.json"), JSON.stringify({ name: "Ada", user: "Sam", home: join(dir, "state") }));
    const read = (env: Record<string, string>) => Bun.spawnSync(["bun", "-e", `const c = await import("${join(import.meta.dir, "config.ts")}"); console.log(c.STATE_DIR + "|" + c.PERSONA.name)`],
      { env: { ...process.env, AGENT_TALK_PERSONA: join(dir, "persona.json"), AGENT_TALK_HOME: "", ...env } }).stdout.toString().trim();
    const clean = { ...process.env }; delete clean.AGENT_TALK_HOME;
    const out = Bun.spawnSync(["bun", "-e", `const c = await import("${join(import.meta.dir, "config.ts")}"); console.log(c.STATE_DIR + "|" + c.PERSONA.name)`],
      { env: { ...clean, AGENT_TALK_PERSONA: join(dir, "persona.json") } }).stdout.toString().trim();
    expect(out).toBe(`${join(dir, "state")}|Ada`);
    expect(read({ AGENT_TALK_HOME: "/tmp/elsewhere" })).toBe("/tmp/elsewhere|Ada");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("agent-talk maps each command to its script, and a profile to its persona file", () => {
  const { plan } = require("./cli.ts");
  const { mkdtempSync, rmSync } = require("node:fs");
  const { tmpdir } = require("node:os");
  const { join } = require("node:path");
  const dir = mkdtempSync(join(tmpdir(), "agent-talk-cli-"));
  require("node:fs").writeFileSync(join(dir, "persona.json"), JSON.stringify({ home: "state" }));
  try {
    const t = plan(["--profile", dir, "talk", "--brain", "hermes"], {});
    expect(t.script).toBe("talk.ts"); expect(t.args).toEqual(["--brain", "hermes"]); expect(t.env.AGENT_TALK_PERSONA).toBe(join(dir, "persona.json"));
    expect(plan(["phone"], {}).script).toBe("phone.ts");
    expect(plan(["persona"], {}).args).toEqual(["--persona-only"]);
    expect(plan(["persona", "hermes:noir"], {}).args).toEqual(["--persona-only", "--personality", "hermes:noir", "--yes"]);
    expect(plan(["talk", "--profile", dir], {}).env.AGENT_TALK_PERSONA).toBe(join(dir, "persona.json"));   // flag after the command too
    expect(plan([], {}).error).toContain("usage");
    expect(plan(["persona", "--help"], {}).error).toContain("usage");                     // help, never an interactive run
    expect(plan(["talk", "-h"], {}).error).toContain("usage");
    expect(plan(["persona", "--profile", "--help"], {}).error).toContain("usage");          // not taken as the folder
    expect(plan([], {}).error).toContain("blackmarket, companion, teacher, unfiltered, or hermes:<name>");
    expect(plan(["dance"], {}).error).toContain('unknown command "dance"');
    expect(plan(["--profile", join(dir, "nope"), "talk"], {}).error).toContain("profile folder not found");
    expect(plan(["--profile"], {}).error).toContain("needs a folder");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("inherited names are never commands or Hermes personalities", () => {
  const { plan } = require("./cli.ts");
  const { hermesText, personaLine } = require("./config.ts");
  expect(plan(["toString"], {}).error).toContain('unknown command "toString"');
  expect(plan(["constructor"], {}).error).toContain("unknown command");
  const cfg = { agent: { personalities: { mine: "You are mine." } } };
  expect(hermesText("toString", cfg)).toBeNull();
  expect(hermesText("mine", cfg)).toBe("You are mine.");
  expect(hermesText("mine", { agent: { personalities: { mine: { nested: 1 } } } })).toBeNull();
  const base = { name: "Ada", user: "Sam", voice: "v", adult: false, catchphrase: "", codeDirs: [], workNotes: "" };
  expect(personaLine({ ...base, personality: { hermes: "toString" } }, cfg)).toBe('persona: Ada · blackmarket (Hermes has no "toString")');
});

test("setup keeps a persona's own Hermes personality even where this machine's Hermes lacks it", () => {
  const { mkdtempSync, rmSync, writeFileSync, readFileSync } = require("node:fs");
  const { tmpdir } = require("node:os");
  const { join } = require("node:path");
  const dir = mkdtempSync(join(tmpdir(), "agent-talk-keep-"));
  try {
    const file = join(dir, "persona.json");
    writeFileSync(file, JSON.stringify({ name: "Ada", user: "Sam", voice: "v", personality: { hermes: "not_on_this_mac_zz" } }));
    const r = Bun.spawnSync(["bun", join(import.meta.dir, "setup.ts"), "--persona-only", "--yes"],
      { env: { ...process.env, AGENT_TALK_PERSONA: file, AGENT_TALK_MOUTH: "http://127.0.0.1:9", AGENT_TALK_HOME: dir } });
    expect(r.exitCode).toBe(0);
    expect(JSON.parse(readFileSync(file, "utf8")).personality).toEqual({ hermes: "not_on_this_mac_zz" });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("the picker lists only Hermes personalities that load, and previews them as Hermes personalities", () => {
  const { hermesPersonalities } = require("./config.ts");
  const { asPersonality } = require("./setup.ts");
  expect(hermesPersonalities({ agent: { personalities: { good: "You are good.", blank: "  ", obj: { a: 1 }, num: 3 } } })).toEqual(["good"]);
  expect(hermesPersonalities(null)).toEqual([]);
  expect(asPersonality("hermes:good")).toEqual({ hermes: "good" });
  expect(asPersonality("teacher")).toBe("teacher");
});

test("a profile must name its own state folder, and a relative one is from the persona file, not the launch folder", () => {
  const { plan } = require("./cli.ts");
  const { mkdtempSync, mkdirSync, rmSync, writeFileSync } = require("node:fs");
  const { tmpdir } = require("node:os");
  const { join } = require("node:path");
  const dir = mkdtempSync(join(tmpdir(), "agent-talk-home-"));
  try {
    expect(plan(["--profile", dir, "talk"], {}).error).toContain("needs");                 // no persona.json
    writeFileSync(join(dir, "persona.json"), JSON.stringify({ name: "Ada" }));
    expect(plan(["--profile", dir, "phone"], {}).error).toContain('"home"');              // no home
    writeFileSync(join(dir, "persona.json"), JSON.stringify({ name: "Ada", home: "state" }));
    expect(plan(["--profile", dir, "phone"], {}).env.AGENT_TALK_PERSONA).toBe(join(dir, "persona.json"));
    const elsewhere = join(dir, "elsewhere"); mkdirSync(elsewhere);
    const clean = { ...process.env }; delete clean.AGENT_TALK_HOME;
    const out = Bun.spawnSync(["bun", "-e", `const c = await import("${join(import.meta.dir, "config.ts")}"); console.log(c.STATE_DIR)`],
      { cwd: elsewhere, env: { ...clean, AGENT_TALK_PERSONA: join(dir, "persona.json") } }).stdout.toString().trim();
    expect(out).toBe(join(dir, "state"));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a profile may not point its home at the default install's state", () => {
  const { plan } = require("./cli.ts");
  const { mkdtempSync, rmSync, writeFileSync } = require("node:fs");
  const { tmpdir, homedir } = require("node:os");
  const { join } = require("node:path");
  const dir = mkdtempSync(join(tmpdir(), "agent-talk-default-"));
  try {
    const { existsSync, symlinkSync } = require("node:fs");
    const homes = ["~/.agent-talk", "~/.agent-talk/", join(homedir(), ".agent-talk"), "~"];
    if (existsSync(join(homedir(), ".agent-talk"))) { symlinkSync(join(homedir(), ".agent-talk"), join(dir, "alias")); homes.push("alias"); }
    for (const home of homes) {
      writeFileSync(join(dir, "persona.json"), JSON.stringify({ home }));
      expect(plan(["--profile", dir, "phone"], {}).error).toContain("default install's state");
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("one resolver decides the state folder, and the CLI checks the folder a launch would really use", () => {
  const { stateDirFor, sharesDefaultState } = require("./config.ts");
  const { plan } = require("./cli.ts");
  const { mkdtempSync, rmSync, writeFileSync } = require("node:fs");
  const { tmpdir, homedir } = require("node:os");
  const { join } = require("node:path");
  const dir = mkdtempSync(join(tmpdir(), "agent-talk-resolver-"));
  try {
    const file = join(dir, "persona.json");
    expect(stateDirFor(file, { home: " ~/state " }, {})).toBe(join(homedir(), "state"));         // trimmed before ~ is expanded
    expect(stateDirFor(file, { home: "state" }, {})).toBe(join(dir, "state"));
    expect(stateDirFor(file, { home: "state" }, { AGENT_TALK_HOME: "/tmp/x " })).toBe("/tmp/x ");     // exactly as given
    expect(stateDirFor(file, { home: "state" }, { AGENT_TALK_HOME: "  " })).toBe(join(dir, "state"));     // blank means unset
    expect(sharesDefaultState(join(homedir(), ".agent-talk", "."))).toBe(true);
    writeFileSync(file, JSON.stringify({ home: "state" }));
    expect(plan(["--profile", dir, "talk"], { AGENT_TALK_HOME: join(homedir(), ".agent-talk") }).error).toContain("default install's state");
    expect(plan(["--profile", dir, "talk"], { AGENT_TALK_HOME: "~/.agent-talk" }).error).toContain("default install's state");
    writeFileSync(file, JSON.stringify({ name: "Ada" }));                                         // no home, but a separate env home is fine
    expect(plan(["--profile", dir, "talk"], { AGENT_TALK_HOME: join(dir, "elsewhere") }).env.AGENT_TALK_PERSONA).toBe(file);
    writeFileSync(file, JSON.stringify({ home: "state" }));
    expect(plan(["--profile", dir, "talk"], {}).env.AGENT_TALK_HOME).toBe(join(dir, "state"));   // pinned for the child
    writeFileSync(file, "[]");
    expect(plan(["--profile", dir, "talk"], {}).error).toContain("needs");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("the CLI never loads the default persona, and a default persona that moved its home still counts as default", () => {
  const { mkdtempSync, mkdirSync, rmSync, writeFileSync } = require("node:fs");
  const { tmpdir } = require("node:os");
  const { join } = require("node:path");
  const fake = mkdtempSync(join(tmpdir(), "agent-talk-fakehome-"));
  try {
    mkdirSync(join(fake, ".agent-talk"));
    const prof = join(fake, "prof"); mkdirSync(prof);
    const run = (code: string) => Bun.spawnSync(["bun", "-e", code], { env: { ...process.env, HOME: fake, AGENT_TALK_HOME: "", AGENT_TALK_PERSONA: "" } });
    // A broken default persona must not stop a profile launch from being planned.
    writeFileSync(join(fake, ".agent-talk", "persona.json"), "{ not json");
    writeFileSync(join(prof, "persona.json"), JSON.stringify({ home: "state" }));
    const ok = run(`const { plan } = await import("${join(import.meta.dir, "cli.ts")}"); const p = plan(["--profile", "${prof}", "talk"], {}); console.log(p.error ?? p.env.AGENT_TALK_PERSONA)`);
    expect(ok.stdout.toString().trim()).toBe(join(prof, "persona.json"));
    // The default persona moved its state to ~/elsewhere: a profile pointing there is refused.
    writeFileSync(join(fake, ".agent-talk", "persona.json"), JSON.stringify({ home: "~/elsewhere" }));
    writeFileSync(join(prof, "persona.json"), JSON.stringify({ home: join(fake, "elsewhere") }));
    const no = run(`const { plan } = await import("${join(import.meta.dir, "cli.ts")}"); console.log(plan(["--profile", "${prof}", "talk"], {}).error ?? "allowed")`);
    expect(no.stdout.toString()).toContain("default install's state");
  } finally { rmSync(fake, { recursive: true, force: true }); }
});

test("the picker lists the presets and the persona's own Hermes personality, not every Hermes one", () => {
  const { mkdtempSync, mkdirSync, rmSync, writeFileSync } = require("node:fs");
  const { tmpdir } = require("node:os");
  const { join } = require("node:path");
  const fake = mkdtempSync(join(tmpdir(), "agent-talk-picker-"));
  try {
    mkdirSync(join(fake, ".hermes"));
    writeFileSync(join(fake, ".hermes", "config.yaml"), "agent:\n  personalities:\n    pirate: Arr.\n    kawaii: Cute.\n    mine: You are mine.\n");
    const file = join(fake, "persona.json");
    writeFileSync(file, JSON.stringify({ name: "Ada", user: "Sam", voice: "v", personality: { hermes: "mine" } }));
    const run = (...extra: string[]) => Bun.spawnSync(["bun", join(import.meta.dir, "setup.ts"), "--persona-only", "--yes", "--dry-run", ...extra],
      { env: { ...process.env, HOME: fake, AGENT_TALK_PERSONA: file, AGENT_TALK_HOME: join(fake, "state"), AGENT_TALK_MOUTH: "http://127.0.0.1:9" } });
    const listed = Bun.spawnSync(["bun", join(import.meta.dir, "setup.ts"), "--persona-only", "--dry-run"],
      { stdin: new Blob(["\n\nn\n\n"]), env: { ...process.env, HOME: fake, AGENT_TALK_PERSONA: file, AGENT_TALK_HOME: join(fake, "state"), AGENT_TALK_MOUTH: "http://127.0.0.1:9" } }).stdout.toString();
    expect(run().stdout.toString()).not.toContain("Personalities:");                               // --yes switches without a menu
    expect(listed).toContain("5. mine");
    expect(listed).toContain("your own, from Hermes (current)");
    expect(listed).not.toContain("pirate");
    expect(listed).toContain("Or type hermes:<name>");
    expect(listed).toContain('"personality":{"hermes":"mine"}');                                   // Enter keeps it
    expect(run("--personality", "mine").stdout.toString()).toContain('"personality":{"hermes":"mine"}'); // by its shown name
    expect(run("--personality", "hermes:pirate").stdout.toString()).toContain('"personality":{"hermes":"pirate"}'); // unlisted, typed
    // A Hermes personality named like a preset, or like a menu number, is still kept on Enter.
    writeFileSync(join(fake, ".hermes", "config.yaml"), "agent:\n  personalities:\n    teacher: Mine.\n    \"2\": Two.\n");
    for (const key of ["teacher", "2"]) {
      writeFileSync(file, JSON.stringify({ name: "Ada", user: "Sam", voice: "v", personality: { hermes: key } }));
      expect(run().stdout.toString()).toContain(`"personality":{"hermes":"${key}"}`);
    }
    expect(run("--personality", "teacher").stdout.toString()).toContain('"personality":"teacher"');
    expect(run("--personality", "guide").stdout.toString()).toContain('"personality":"teacher"');        // the old name saves the new one          // a typed preset name is the preset
    writeFileSync(file, JSON.stringify({ name: "Ada", user: "Sam", voice: "v", personality: "teacher" }));
    const plain = Bun.spawnSync(["bun", join(import.meta.dir, "setup.ts"), "--persona-only", "--dry-run"],
      { stdin: new Blob(["\n\nn\n\n"]), env: { ...process.env, HOME: fake, AGENT_TALK_PERSONA: file, AGENT_TALK_HOME: join(fake, "state"), AGENT_TALK_MOUTH: "http://127.0.0.1:9" } }).stdout.toString();
    expect(plain).toContain("4. unfiltered");
    expect(plain).not.toContain("5.");                                                             // no Hermes line without one
  } finally { rmSync(fake, { recursive: true, force: true }); }
});

test("a --yes switch prints no voice menu even when the mouth lists voices; an interactive run does", async () => {
  const { mkdtempSync, rmSync, writeFileSync } = require("node:fs");
  const { tmpdir } = require("node:os");
  const { join } = require("node:path");
  const dir = mkdtempSync(join(tmpdir(), "agent-talk-voices-"));
  const mouth = Bun.serve({ port: 0, fetch: () => Response.json({ voices: ["alpha_voice", "beta_voice"] }) });
  try {
    const file = join(dir, "persona.json");
    writeFileSync(file, JSON.stringify({ name: "Ada", user: "Sam", voice: "alpha_voice", personality: "teacher" }));
    const env = { ...process.env, AGENT_TALK_PERSONA: file, AGENT_TALK_HOME: join(dir, "state"), AGENT_TALK_MOUTH: `http://127.0.0.1:${mouth.port}` };
    // Async spawns: a synchronous one would block this process, and the mock mouth here could never answer.
    const out = async (args: string[], input = "") => {
      const p = Bun.spawn(["bun", join(import.meta.dir, "setup.ts"), ...args], { env, stdin: new Blob([input]), stdout: "pipe", stderr: "pipe" });
      const text = await new Response(p.stdout).text(); await p.exited; return text;
    };
    const quiet = await out(["--persona-only", "--yes", "--dry-run", "--personality", "companion"]);
    expect(quiet).not.toContain("Voices in agent-voice");
    expect(quiet).toContain('"personality":"companion"');
    const menu = await out(["--persona-only", "--dry-run"], "\n\n\nn\n\n");
    expect(menu).toContain("2. beta_voice");
  } finally { mouth.stop(true); rmSync(dir, { recursive: true, force: true }); }
});

test("the old preset name guide still loads, as teacher", () => {
  const { personalityText, presetText, personaLine, canonicalPreset } = require("./config.ts");
  const base = { name: "Ada", user: "Sam", voice: "v", adult: false, catchphrase: "", codeDirs: [], workNotes: "" };
  expect(canonicalPreset("guide")).toBe("teacher");
  expect(canonicalPreset("toString")).toBe("toString");
  expect(personalityText({ ...base, personality: "guide" })).toBe(presetText("teacher", base));
  expect(personaLine({ ...base, personality: "guide" })).toBe("persona: Ada · teacher");
});

test("a persona file still saying guide opens the picker on teacher, and Enter saves teacher", () => {
  const { mkdtempSync, rmSync, writeFileSync } = require("node:fs");
  const { tmpdir } = require("node:os");
  const { join } = require("node:path");
  const dir = mkdtempSync(join(tmpdir(), "agent-talk-legacy-"));
  try {
    const file = join(dir, "persona.json");
    writeFileSync(file, JSON.stringify({ name: "Ada", user: "Sam", voice: "v", personality: "guide" }));
    const r = Bun.spawnSync(["bun", join(import.meta.dir, "setup.ts"), "--persona-only", "--dry-run"],
      { stdin: new Blob(["\n\nn\n\n"]), env: { ...process.env, AGENT_TALK_PERSONA: file, AGENT_TALK_HOME: join(dir, "state"), AGENT_TALK_MOUTH: "http://127.0.0.1:9" } }).stdout.toString();
    expect(r).toContain("Personality (number or name) [teacher]");
    expect(r).not.toContain("Enter keeps your own");                                              // not mistaken for custom text
    expect(r).toContain('"personality":"teacher"');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
