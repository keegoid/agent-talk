import { expect, test } from "bun:test";
import { ADULT_PRESETS, PRESETS, personalityText, presetText } from "./config.ts";
import { DESCRIPTIONS } from "./setup.ts";

const ada = { name: "Ada", user: "Sam", adult: false };

test("the shipped personalities: the default first, each described in the picker, placeholders filled in", () => {
  expect(PRESETS[0]).toBe("companion");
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
