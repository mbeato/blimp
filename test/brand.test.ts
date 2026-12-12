// The Mac artwork, the iPhone airship, and the 1024-square RGB icon App Store Connect takes.

import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { inflateSync } from "node:zlib";
import { rgbPng } from "../scripts/icons";

const root = join(import.meta.dir, "..");
const read = (p: string) => readFileSync(join(root, p));

const copies: [string, string][] = [
  ["brand/blimp-silver.svg", "app/src/assets/blimp-silver.svg"],
  ["brand/blimp-ink.svg", "app/src/assets/blimp-ink.svg"],
];

test.each(copies)("%s is shipped unchanged as %s", (source, copy) => {
  expect(read(copy).toString()).toBe(read(source).toString());
});

test("launch, unlock and in-app marks use the airship from the iPhone icon", () => {
  const assets = "ios/Blimp/Assets.xcassets";
  const silver = read(`${assets}/BlimpGlyphOnDark.imageset/blimp-silver.svg`).toString();
  const ink = read(`${assets}/BlimpGlyph.imageset/blimp-ink.svg`).toString();
  const icon = read("ios/app-icon.svg").toString();
  const drawing = icon.match(/<g transform=.*?<\/g>/s)![0];
  expect(silver).toContain(drawing);
  expect(read(`${assets}/BlimpGlyph.imageset/blimp-silver.svg`).toString()).toBe(silver);
  for (const path of drawing.matchAll(/ d="[^"]+"/g)) expect(ink).toContain(path[0]);
});

test("the iPhone icon is a 1024 × 1024 PNG, 8-bit RGB with no alpha", () => {
  const png = read("ios/Blimp/Assets.xcassets/AppIcon.appiconset/AppIcon.png");
  expect(png.subarray(12, 16).toString()).toBe("IHDR");
  expect(png.readUInt32BE(16)).toBe(1024);
  expect(png.readUInt32BE(20)).toBe(1024);
  expect(png[24]).toBe(8);
  expect(png[25]).toBe(2);
});

test("rgbPng drops the alpha and keeps each pixel's colour, rows unfiltered", () => {
  const rgba = new Uint8Array([255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 255, 255, 9, 9, 9, 255]);
  const png = rgbPng(rgba, 2, 2);
  expect([...png.subarray(0, 8)]).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  expect(png.readUInt32BE(16)).toBe(2);
  expect(png[25]).toBe(2);
  expect(png.subarray(37, 41).toString()).toBe("IDAT");
  const raw = inflateSync(png.subarray(41, 41 + png.readUInt32BE(33)));
  expect([...raw]).toEqual([0, 255, 0, 0, 0, 255, 0, 0, 0, 0, 255, 9, 9, 9]);
  expect(png.subarray(png.length - 8, png.length - 4).toString()).toBe("IEND");
});
