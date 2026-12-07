import { describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";

const root = path.resolve(__dirname, "../..");
const read = (rel) => fs.readFileSync(path.join(root, rel), "utf8");
const theme = read("lib/public/css/theme.css");
const shell = read("lib/public/css/shell.css");

const listJsFiles = (dir) =>
  fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return listJsFiles(full);
    return entry.name.endsWith(".js") ? [full] : [];
  });

describe("frontend/typography (ALPH-69 phase 1b)", () => {
  it("self-hosts the upright JetBrains Mono with no third-party font request", () => {
    for (const page of ["lib/public/setup.html", "lib/public/login.html"]) {
      const html = read(page);
      expect(html, page).not.toMatch(/fonts\.(googleapis|gstatic)\.com|rel="preconnect"/);
      expect(html.indexOf("./css/theme.css"), page).toBeGreaterThan(-1);
    }
    const faces = [...theme.matchAll(/@font-face \{([^}]*)\}/g)].map((m) => m[1]);
    expect(faces).toHaveLength(2);
    for (const face of faces) {
      expect(face).toContain('font-family: "JetBrains Mono";');
      expect(face).toContain("font-style: normal;");
      expect(face).toContain("font-display: swap;");
      expect(face).toMatch(/unicode-range:/);
    }
    expect(faces[0]).toContain('src: url("fonts/jetbrains-mono-latin-ext.woff2") format("woff2");');
    expect(faces[0]).toMatch(/unicode-range:\s*U\+0100-02BA/);
    expect(faces[1]).toContain('src: url("fonts/jetbrains-mono-latin.woff2") format("woff2");');
    expect(faces[1]).toMatch(/unicode-range:\s*U\+0000-00FF/);
    for (const [file, maxKb] of [["jetbrains-mono-latin.woff2", 40], ["jetbrains-mono-latin-ext.woff2", 16]]) {
      const bytes = fs.readFileSync(path.join(root, "lib/public/css/fonts", file));
      expect(bytes.subarray(0, 4).toString("latin1"), file).toBe("wOF2");
      expect(bytes.length / 1024, file).toBeLessThan(maxKb);
    }
    expect(read("lib/public/css/fonts/jetbrains-mono-OFL.txt")).toMatch(/SIL Open Font License, Version 1\.1/);
  });

  it("names the mono face only in the token, so every data surface follows it", () => {
    for (const file of ["theme", "shell", "sidebar", "file-tree", "file-viewer", "cron", "agents"]) {
      const css = read("lib/public/css/" + file + ".css")
        .replace(/--font-mono:[^;]*;/, "")
        .replace(/@font-face \{[^}]*\}/g, "")
        .replace(/\/\*[\s\S]*?\*\//g, "");
      expect(css, file).not.toMatch(/JetBrains Mono/);
    }
  });

  it("uses only type scale tokens for font sizes in theme.css and shell.css", () => {
    for (const [name, css] of [["theme", theme], ["shell", shell]]) {
      const sizes = [...css.matchAll(/(?<!-)font-size:\s*([^;]+);/g)].map((m) => m[1].trim());
      expect(sizes.length, name).toBeGreaterThan(0);
      for (const size of sizes) {
        expect(size, name).toMatch(/^(var\(--font-size-(caption|small|copy|heading|stat|title)\)|max\(var\(--font-size-caption\), 0\.93em\)|inherit)$/);
      }
    }
  });

  it("leaves no off-scale arbitrary font sizes in Setup UI components outside chat and relay", () => {
    const offenders = listJsFiles(path.join(root, "lib/public/js"))
      .filter((file) => !/components[\\/](chat|relay-tab)[\\/]/.test(file))
      .flatMap((file) =>
        [...fs.readFileSync(file, "utf8").matchAll(/\btext-(\[\d+px\]|lg|2xl)(?![\w-])/g)].map(
          (m) => path.relative(root, file) + ": " + m[0],
        ),
      );
    expect(offenders).toEqual([]);
  });

});
