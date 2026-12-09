// Writes the gallery cards of cards.json as PNGs: each card.html filled in, shown in the Electron the side browser
// pins (scripts/browser-smoke.sh downloads it) at 1600 by 1000, and captured.   node cards.mjs [name ...]
// Run it from this folder with COCKPIT_BROWSER_ELECTRON naming an Electron binary, or let it find the pinned one.

import { readFileSync, writeFileSync, mkdtempSync, rmSync, existsSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "../../..");
const cards = JSON.parse(readFileSync(join(here, "cards.json"), "utf8"));
const template = readFileSync(join(here, "card.html"), "utf8");
const names = process.argv.slice(2).length ? process.argv.slice(2) : Object.keys(cards);

function electron() {
  if (process.env.COCKPIT_BROWSER_ELECTRON) return process.env.COCKPIT_BROWSER_ELECTRON;
  const { version } = JSON.parse(readFileSync(join(root, "browser/pins.json"), "utf8")).electron;
  const path = join(process.env.HOME, ".cache/cockpit-ci/electron", version, "Electron.app/Contents/MacOS/Electron");
  if (!existsSync(path)) throw new Error(`no Electron at ${path}: run sh scripts/browser-smoke.sh once, or set COCKPIT_BROWSER_ELECTRON`);
  return path;
}

const escape = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;");

/** The page of one card: each shot is a crop of a docs/app picture, scaled to its width, at its place. */
function page(card) {
  // A card may draw its panels itself, as HTML in a file beside this one, instead of cropping screenshots.
  const drawn = card.panels ? [`<style>${readFileSync(join(here, "panels.css"), "utf8")}</style>`, readFileSync(join(here, card.panels), "utf8")] : [];
  const shots = drawn.concat((card.shots ?? []).map((s) => {
    const [x, y, w, h] = s.crop;
    const scale = s.width / w;
    const picture = join(root, "docs/app", `${s.picture}.png`);
    if (!existsSync(picture)) throw new Error(`${picture} is missing`);
    // Inline, so the page needs no file access.
    const bytes = readFileSync(picture);
    const data = `data:image/png;base64,${bytes.toString("base64")}`;
    const pictureWidth = bytes.readUInt32BE(16);
    const style = `left:${s.at[0]}px;top:${s.at[1]}px;width:${s.width}px;height:${Math.round(h * scale)}px;background-image:url('${data}');background-size:${Math.round(pictureWidth * scale)}px auto;background-position:-${Math.round(x * scale)}px -${Math.round(y * scale)}px`;
    // A tag names the panel, sitting on its top edge.
    const tag = s.tag ? `<div class="tag" style="left:${s.at[0] + 14}px;top:${s.at[1] - 18}px">${escape(s.tag)}</div>` : "";
    return `<div class="shot" style="${style}"></div>${tag}`;
  }));
  // A line in orange after the shots, such as what the card leaves out.
  const more = card.more ? `<div class="more" style="left:${card.more.at[0]}px;top:${card.more.at[1]}px">${escape(card.more.text)}</div>` : "";
  const vars = Object.entries(card.colors ?? {}).map(([k, v]) => `--${k}:${v}`).join(";");
  return template.replace("{{class}}", card.header ?? "").replace("{{vars}}", vars).replace("{{more}}", more).replace("{{label}}", escape(card.label)).replace("{{title}}", escape(card.title)).replace("{{caption}}", escape(card.caption)).replace("{{shots}}", shots.join("\n  "));
}

const work = mkdtempSync(join(tmpdir(), "cockpit-cards-"));
const main = `
const { app, BrowserWindow } = require("electron");
const { writeFileSync } = require("fs");
const [page, out] = process.argv.slice(-2);
// The capture keeps the page's sRGB colours instead of converting them to the screen's profile, which dulls them.
app.commandLine.appendSwitch("force-color-profile", "srgb");
app.whenReady().then(async () => {
  // Painted while hidden: the window never shows, and the capture waits for its first frame after the pictures.
  const win = new BrowserWindow({ width: 1600, height: 1000, show: false, frame: false, useContentSize: true, paintWhenInitiallyHidden: true, webPreferences: { backgroundThrottling: false, offscreen: true } });
  win.webContents.setZoomFactor(1);
  await win.loadFile(page);
  // The pictures are large: the capture waits for every one to be drawn.
  await win.webContents.executeJavaScript(\`Promise.all([...document.querySelectorAll(".shot")].map((el) => new Promise((done) => {
    const img = new Image();
    img.onload = img.onerror = done;
    img.src = getComputedStyle(el).backgroundImage.slice(5, -2);
  })))\`);
  await new Promise((r) => setTimeout(r, 600));
  const image = await win.webContents.capturePage({ x: 0, y: 0, width: 1600, height: 1000 });
  // A 1600 by 1000 PNG whatever the screen's scale.
  writeFileSync(out, image.resize({ width: 1600, height: 1000 }).toPNG());
  app.quit();
});
`;
writeFileSync(join(work, "main.cjs"), main);
writeFileSync(join(work, "package.json"), JSON.stringify({ name: "cards", main: "main.cjs" }));
try {
  for (const name of names) {
    const card = cards[name];
    if (!card) throw new Error(`no card named ${name}`);
    const html = join(work, `${name}.html`);
    writeFileSync(html, page(card));
    const out = join(root, card.out);
    execFileSync(electron(), [work, html, out], { stdio: "inherit", env: { ...process.env, ELECTRON_ENABLE_LOGGING: "" } });
    console.log(out);
  }
} finally {
  rmSync(work, { recursive: true, force: true });
}
