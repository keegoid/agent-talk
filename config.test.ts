import { expect, test } from "bun:test";
import { ADULT_PRESETS, DEFAULT_PRESET, PRESETS, personalityText, presetText } from "./config.ts";
import { DESCRIPTIONS, SAMPLES, plistXml, sampleLine } from "./setup.ts";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ada = { name: "Ada", user: "Sam", adult: false };

test("the shipped personalities: the default first, each described in the picker, placeholders filled in", () => {
  expect(DEFAULT_PRESET).toBe("blackmarket");
  expect(PRESETS[0]).toBe(DEFAULT_PRESET);
  expect(PRESETS).toEqual(expect.arrayContaining(["companion", "blackmarket", "guide", "unfiltered"]));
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
  expect(personalityText({ ...base, personality: "guide" })).toContain("calm, patient");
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

test("each preset has a fixed sample line: names filled in, no gendered words, no opening swear", () => {
  for (const p of PRESETS) {
    expect(SAMPLES[p]).toBeTruthy();
    const line = sampleLine(p, "Ada", "Sam");
    expect(line).toContain("Ada");
    expect(line).not.toMatch(/\{name\}|\{user\}/);
    expect(line).not.toMatch(/\b(guy|girl|man|woman|he|she|him|her|dude|lady)\b/i);
    expect(line).not.toMatch(/^\W*(fuck|shit|hell)\b/i);
  }
  expect(sampleLine("companion", "{user}bot", "Sam")).toContain("I'm {user}bot");
  expect(sampleLine("toString", "Ada", "Sam")).toBe("I'm Ada.");
});
