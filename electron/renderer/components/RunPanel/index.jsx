// Run & Debug v1: Run panel — launch configs, runners, npm scripts, history.
// Executes via the main run engine (pty); the console below is a REAL xterm (colors,
// links, input) and the full log goes to the Output panel's "Run" channel.
// Debug adapters (DAP, breakpoints, variables, watch) are phase 2.
import React, { useState, useEffect, useRef, useCallback } from "react";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { WebLinksAddon } from "@xterm/addon-web-links";
import "@xterm/xterm/css/xterm.css";
import { cssVar } from "../shared/theme.js";
import { getActiveEditorPath } from "../Editor/shared.js";

// No process.* in the renderer (context isolation) — detect the platform via UA
const isWin = typeof navigator !== "undefined" && /win/i.test(`${navigator.platform || ""} ${navigator.userAgent || ""}`);
const HIST_MAX = 10;

const stripAnsi = (s) =>
  String(s ?? "")
    .replace(/\x1b\][^\x07]*\x07/g, "")
    .replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, "");
// NOTE: don't DELETE \r — progress bars/spinners send \r for same-line overwrites;
// the Output panel handles it.

// ── Shell helpers (compiled languages compile+run in one pty) ──────────────
const SHELL_BIN = isWin ? "cmd.exe" : "sh";
const SHELL_FLAG = isWin ? "/c" : "-c";
// Double-quote when the path contains spaces / shell chars.
const q = (s) => {
  const t = String(s ?? "");
  if (/(?:\r|\n)/.test(t)) throw new Error("Invalid run path: newlines are not allowed.");
  if (isWin) {
    if (/(?:\r|\n|\")/.test(t)) throw new Error("Invalid Windows run path.");
    return /[\s&|<>^()!]/.test(t) ? `"${t}"` : t;
  }
  if (/[^a-zA-Z0-9_\/.:\-]/.test(t)) {
    return `'${t.replace(/'/g, () => `'\\''`)}'`;
  }
  return t;
};
const clsOf = (f) => baseName(f).replace(/\.[^.]+$/, "");
const dirOf = (f) => {
  const s = String(f || "");
  const i = Math.max(s.lastIndexOf("/"), s.lastIndexOf("\\"));
  return i > 0 ? s.slice(0, i) : "";
};
const exeOf = (f) => {
  const d = dirOf(f);
  const sep = String(f || "").includes("\\") ? "\\" : "/";
  return `${d ? `${d}${sep}` : ""}${clsOf(f)}${isWin ? ".exe" : ""}`;
};
// probe version-string vs actual binary: python/lua/npm binaries live in a separate field.
// Default is "python" ("py" launcher is missing on many machines — probes/
// main-engine switch to the right binary as soon as it is found).
const pyBin = (probes) => (probes?.pythonCmd) || "python";
const npmBin = (probes) => (probes?.npmCmd) || "npm";
const luaBin = (probes) => (probes?.luaCmd) || "lua";

// extension -> builder(file, probes) => { cmd, args, cwd?, live? } | { missing: "tool" }
// Single-binary ones are simple; compile ones (c/cpp/java/rust/kotlin) build a
// shell string so `javac && java` happens in one run.
const RUNNERS = {
  ".js":  { runtimes: ["node"], build: (f) => ({ cmd: "node", args: [f] }) },
  ".mjs": { runtimes: ["node"], build: (f) => ({ cmd: "node", args: [f] }) },
  ".cjs": { runtimes: ["node"], build: (f) => ({ cmd: "node", args: [f] }) },
  ".jsx": { runtimes: ["tsx", "node"], build: (f, p) => p?.tsx ? ({ cmd: "tsx", args: [f] }) : ({ cmd: "node", args: [f] }) },
  ".ts":  { runtimes: ["tsx", "tsnode", "deno", "bun", "node"], build: (f, p) => {
    if (p?.tsx) return { cmd: "tsx", args: [f] };
    if (p?.tsnode) return { cmd: "ts-node", args: [f] };
    if (p?.deno) return { cmd: "deno", args: ["run", f] };
    if (p?.bun) return { cmd: "bun", args: [f] };
    return { cmd: "node", args: ["--experimental-strip-types", f] };
  } },
  ".mts": { runtimes: ["tsx", "tsnode", "deno", "bun", "node"], build: (f, p) => {
    if (p?.tsx) return { cmd: "tsx", args: [f] };
    if (p?.tsnode) return { cmd: "ts-node", args: [f] };
    if (p?.deno) return { cmd: "deno", args: ["run", f] };
    if (p?.bun) return { cmd: "bun", args: [f] };
    return { cmd: "node", args: ["--experimental-strip-types", f] };
  } },
  ".cts": { runtimes: ["tsx", "tsnode", "deno", "bun", "node"], build: (f, p) => {
    if (p?.tsx) return { cmd: "tsx", args: [f] };
    if (p?.tsnode) return { cmd: "ts-node", args: [f] };
    return { cmd: "node", args: ["--experimental-strip-types", f] };
  } },
  ".tsx": { runtimes: ["tsx", "tsnode"], build: (f, p) => {
    if (p?.tsx) return { cmd: "tsx", args: [f] };
    if (p?.tsnode) return { cmd: "ts-node", args: [f] };
    return { missing: "tsx" };
  } },
  ".py":  { runtimes: ["python"], build: (f, p) => ({ cmd: pyBin(p), args: [f] }) },
  ".pyw": { runtimes: ["python"], build: (f, p) => ({ cmd: pyBin(p), args: [f] }) },
  ".php": { runtimes: ["php"], build: (f) => ({ cmd: "php", args: [f] }) },
  ".go":  { runtimes: ["go"], build: (f) => ({ cmd: "go", args: ["run", f] }) },
  ".java": { runtimes: ["javac", "java"], build: (f, p) => {
    if (p?.javac && p?.java) {
      const d = dirOf(f) || ".";
      return { cmd: SHELL_BIN, args: [SHELL_FLAG, `javac ${q(f)} && java -cp ${q(d)} ${clsOf(f)}`] };
    }
    if (p?.java) return { cmd: "java", args: [f] }; // JDK 11+ single-file mode
    return { missing: "java" };
  } },
  ".c": { runtimes: ["gcc", "clang", "gpp"], build: (f, p) => {
    const cc = p?.gcc ? "gcc" : p?.clang ? "clang" : p?.gpp ? "g++" : null;
    if (!cc) return { missing: "gcc" };
    return { cmd: SHELL_BIN, args: [SHELL_FLAG, `${cc} ${q(f)} -o ${q(exeOf(f))} && ${q(exeOf(f))}`] };
  } },
  ".h": { runtimes: ["gcc"], build: () => ({ missing: "gcc" }) },
  ".cpp": { runtimes: ["gpp", "clang", "gcc"], build: (f, p) => {
    const cxx = p?.gpp ? "g++" : p?.clang ? "clang++" : p?.gcc ? "gcc" : null;
    if (!cxx) return { missing: "g++" };
    return { cmd: SHELL_BIN, args: [SHELL_FLAG, `${cxx} ${q(f)} -o ${q(exeOf(f))} && ${q(exeOf(f))}`] };
  } },
  ".cc": { runtimes: ["gpp", "clang"], build: (f, p) => {
    const cxx = p?.gpp ? "g++" : p?.clang ? "clang++" : null;
    if (!cxx) return { missing: "g++" };
    return { cmd: SHELL_BIN, args: [SHELL_FLAG, `${cxx} ${q(f)} -o ${q(exeOf(f))} && ${q(exeOf(f))}`] };
  } },
  ".cxx": { runtimes: ["gpp", "clang"], build: (f, p) => {
    const cxx = p?.gpp ? "g++" : p?.clang ? "clang++" : null;
    if (!cxx) return { missing: "g++" };
    return { cmd: SHELL_BIN, args: [SHELL_FLAG, `${cxx} ${q(f)} -o ${q(exeOf(f))} && ${q(exeOf(f))}`] };
  } },
  ".rs": { runtimes: ["cargo", "rustc"], build: (f, p) => {
    if (p?.rustc) return { cmd: SHELL_BIN, args: [SHELL_FLAG, `rustc ${q(f)} -o ${q(exeOf(f))} && ${q(exeOf(f))}`] };
    return { missing: "rustc" };
  } },
  ".cs": { runtimes: ["dotnet"], build: (f) => ({ cmd: "dotnet", args: ["run", f] }) },
  ".rb": { runtimes: ["ruby"], build: (f) => ({ cmd: "ruby", args: [f] }) },
  ".lua": { runtimes: ["lua"], build: (f, p) => ({ cmd: luaBin(p), args: [f] }) },
  ".pl": { runtimes: ["perl"], build: (f) => ({ cmd: "perl", args: [f] }) },
  ".r":  { runtimes: ["rscript"], build: (f) => ({ cmd: "Rscript", args: [f] }) },
  ".jl": { runtimes: ["julia"], build: (f) => ({ cmd: "julia", args: [f] }) },
  ".dart": { runtimes: ["dart"], build: (f) => ({ cmd: "dart", args: [f] }) },
  ".swift": { runtimes: ["swift"], build: (f) => ({ cmd: "swift", args: [f] }) },
  ".kt": { runtimes: ["kotlinc", "kotlin", "java"], build: (f, p) => {
    if (p?.kotlinc && p?.java) {
      const d = dirOf(f) || ".";
      const sep = String(f || "").includes("\\") ? "\\" : "/";
      const jar = `${d}${sep}${clsOf(f)}.jar`;
      return { cmd: SHELL_BIN, args: [SHELL_FLAG, `kotlinc ${q(f)} -include-runtime -d ${q(jar)} && java -jar ${q(jar)}`] };
    }
    if (p?.kotlin) return { cmd: "kotlin", args: [f] };
    return { missing: "kotlinc" };
  } },
  ".sh": { runtimes: ["bash"], build: (f, p) => ({ cmd: p?.bash ? "bash" : "sh", args: [f] }) },
  ".bat": { runtimes: [], build: (f) => isWin ? ({ cmd: "cmd.exe", args: ["/c", f] }) : ({ missing: "cmd.exe" }) },
  ".cmd": { runtimes: [], build: (f) => isWin ? ({ cmd: "cmd.exe", args: ["/c", f] }) : ({ missing: "cmd.exe" }) },
  ".ps1": { runtimes: ["pwsh"], build: (f) => isWin
    ? ({ cmd: "powershell", args: ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", f] })
    : ({ cmd: "pwsh", args: ["-File", f] }) },
  ".html": { runtimes: [], build: (f) => ({ live: true, file: f }) },
  ".htm": { runtimes: [], build: (f) => ({ live: true, file: f }) },
};
// ── Auto-install helper — install missing deps before the run button ────
const getInstallCommand = async (root, probes) => {
  if (!root) return null;
  const api = window.electronAPI;
  if (!api?.stat) return null;
  const exists = async (p) => {
    try { const s = await api.stat(p); return !!s?.exists; } catch { return false; }
  };
  const join = (f) => `${String(root).replace(/[\\/]+$/, "")}/${f}`;
  // Node: package.json + missing node_modules → npm/yarn/pnpm/bun install
  if (await exists(join("package.json"))) {
    const hasModules = await exists(join("node_modules"));
    if (!hasModules) {
      if (await exists(join("yarn.lock"))) return { cmd: "yarn", args: ["install"], cwd: root, label: "yarn install" };
      if (await exists(join("pnpm-lock.yaml"))) return { cmd: "pnpm", args: ["install"], cwd: root, label: "pnpm install" };
      if (await exists(join("bun.lockb"))) return { cmd: "bun", args: ["install"], cwd: root, label: "bun install" };
      const npm = npmBin(probes);
      return { cmd: npm, args: ["install"], cwd: root, label: `${npm} install` };
    }
  }
  // Python: requirements.txt → pip install (only if venv not ready — pip will be no-op if satisfied)
  if (await exists(join("requirements.txt"))) {
    const py = pyBin(probes);
    return { cmd: py, args: ["-m", "pip", "install", "-r", "requirements.txt"], cwd: root, label: `${py} -m pip install -r requirements.txt` };
  }
  // Go: go.mod → go mod tidy
  if (await exists(join("go.mod"))) {
    return { cmd: "go", args: ["mod", "tidy"], cwd: root, label: "go mod tidy" };
  }
  // Rust: Cargo.toml → cargo fetch (optional, cargo run will fetch)
  return null;
};

// Build a fresh runner for a file (decide binary/missing from probes).
const buildRunnerForFile = (file, probes) => {
  if (!file) return null;
  const dot = (() => { const b = baseName(file); const i = b.lastIndexOf("."); return i >= 0 ? b.slice(i).toLowerCase() : ""; })();
  const def = RUNNERS[dot];
  if (!def) return null;
  try {
    const spec = def.build(file, probes || null);
    if (!spec || spec.missing) {
      const miss = spec?.missing || (def.runtimes?.[0] || "runtime");
      return { ok: false, missing: miss, hint: `${miss} not found` };
    }
    if (spec.live) return { ok: true, live: true, file: spec.file };
    const ok = probes
      ? (def.runtimes?.length ? def.runtimes.some((k) => !!probes[k]) : true)
      : true; // probes still unknown → allow (error shows up at spawn)
    return { ok, cmd: spec.cmd, args: spec.args || [], hint: `${spec.cmd} ${baseName(file)}` };
  } catch { return null; }
};
// If the command field holds a full line ("py main.py"), split it quote-aware
// into binary + args. A quoted path ("C:\Program Files\...") stays one
// token. No-op for built-in runners (their cmd never contains spaces).
const splitCmdLine = (cmd, extraArgs) => {
  const c = String(cmd || "").trim();
  const rest = Array.isArray(extraArgs) ? extraArgs : [];
  if (!c || !/[\s]/.test(c)) return { cmd: c, args: rest };
  const parts = c.match(/(?:[^\s"]+|"[^"]*")+/g) || [c];
  const clean = parts.map((p) => p.replace(/^"(.*)"$/, "$1")).filter((p) => p.length > 0);
  if (!clean.length) return { cmd: c, args: rest };
  return { cmd: clean[0], args: [...clean.slice(1), ...rest] };
};
// probe key -> actual command to spawn (legacy; python/lua/npm resolve from probes.
// python default "python" — "py" only when probes.pythonCmd says so.)
const RUNTIME_CMD = { node: "node", python: "python", php: "php", go: "go", npm: isWin ? "npm.cmd" : "npm" };
// Spawn binary (basename, lowercase, no ext) -> mise tool id. Only tools
// mise can actually provide — system toolchains (gcc, kotlinc…) stay on the
// old "not found" error path.
const MISE_TOOL = {
  node: "node", "npm": "node", "npx": "node",
  bun: "bun", deno: "deno",
  python: "python", python3: "python", py: "python", pip: "python", pip3: "python",
  go: "go", cargo: "rust", rustc: "rust",
  dotnet: "dotnet",
  java: "java", mvn: "maven", gradle: "gradle",
  ruby: "ruby", bundle: "ruby",
  php: "php", composer: "php",
  dart: "dart", flutter: "flutter",
  lua: "lua", perl: "perl",
};
const miseToolFor = (cmd) => {
  try {
    const base = String(cmd || "").split(/[\\/]/).pop().toLowerCase().replace(/\.(exe|cmd|bat)$/, "");
    return MISE_TOOL[base] || null;
  } catch { return null; }
};
// Resolve aliases before spawn: py/python/python3, npm, lua variants → probes binary.
// When probes are still unknown, map "py" to "python" (the launcher is often missing;
// main-engine also retries py→python→python3; this only keeps display/hint correct).
const resolveCmd = (cmd, probes) => {
  const c = String(cmd || "");
  if (/^(py|python|python3)(\.exe|\.cmd)?$/i.test(c)) {
    if (probes?.pythonCmd) return probes.pythonCmd;
    if (/^py(\.exe|\.cmd)?$/i.test(c)) return "python";
    return cmd;
  }
  if (/^npm(\.cmd)?$/i.test(c) && probes?.npmCmd) return probes.npmCmd;
  if (/^(lua|lua5\.4|luajit)(\.exe)?$/i.test(c) && probes?.luaCmd) return probes.luaCmd;
  return cmd;
};

const lsKey = (root) => `ibx:runConfigs:${root || "__global__"}`;
const histKey = (root) => `ibx:runHistory:${root || "__global__"}`;
const loadJson = (k, fb) => {
  try {
    const raw = localStorage.getItem(k);
    if (!raw) return fb;
    const v = JSON.parse(raw);
    return Array.isArray(v) ? v : fb;
  } catch { return fb; }
};
const saveJson = (k, v) => {
  try { localStorage.setItem(k, JSON.stringify(v)); } catch {}
};

const baseName = (p) => String(p || "").replace(/.*[\\/]/, "") || String(p || "");
const stripSlash = (p) => String(p || "").replace(/[\\/]+$/, "");
// ── Project auto-detect: MULTIPLE default run configs from the project type ─────
// Priority: npm scripts (ALL, dev>start>serve>watch priority ones first) >
// Makefile > docker-compose > Taskfile > dotnet > cargo > go >
// python entries > ruby > php server > dart > java (gradle/maven) >
// static index.html (Live Server). Empty array = nothing recognized.
export async function detectAutoConfig(root) {
  const configs = [];
  try {
    if (!root) return configs;
    const api = window.electronAPI;
    if (!api?.readDirAll) return configs;
    let entries = [];
    try { entries = (await api.readDirAll(root)) || []; } catch { return configs; }
    const files = entries.filter((e) => !e.isDir).map((e) => String(e.name || ""));
    const lower = new Set(files.map((f) => f.toLowerCase()));
    const has = (n) => lower.has(String(n).toLowerCase());
    const hasExt = (ext) => [...lower].some((f) => f.endsWith(ext));
    const real = (n) => entries.find((e) => !e.isDir && String(e.name).toLowerCase() === String(n).toLowerCase())?.name || n;
    const join = (n) => `${stripSlash(root)}/${n}`;
    // ── 1. npm / bun / pnpm / yarn package.json scripts ──
    if (has("package.json")) {
      try {
        const pkg = JSON.parse((await api.readTextFile(join("package.json"))) || "{}");
        const scripts = pkg?.scripts && typeof pkg.scripts === "object" ? Object.keys(pkg.scripts) : [];
        const pkgName = pkg?.name && typeof pkg.name === "string" ? String(pkg.name) : null;
        // Framework detection — for badge/label
        const allDeps = { ...(pkg?.dependencies || {}), ...(pkg?.devDependencies || {}) };
        const deps = Object.keys(allDeps);
        const framework =
          deps.includes("next") ? "Next.js" :
          deps.includes("nuxt") || deps.includes("nuxt-edge") ? "Nuxt" :
          deps.includes("astro") ? "Astro" :
          deps.includes("@remix-run/react") || deps.includes("@remix-run/node") ? "Remix" :
          deps.includes("svelte") || deps.includes("svelte-kit") ? "Svelte" :
          deps.includes("@angular/core") ? "Angular" :
          deps.includes("react-scripts") ? "Create React App" :
          deps.includes("vite") ? "Vite" :
          deps.includes("@vue/cli-service") ? "Vue CLI" :
          deps.includes("vue") ? "Vue" :
          deps.includes("react") ? "React" :
          deps.includes("expo") ? "Expo" :
          deps.includes("react-native") ? "React Native" :
          deps.includes("electron") ? "Electron" :
          deps.includes("tailwindcss") ? "Tailwind" :
          deps.includes("@types/node") ? "Node.js" :
          deps.includes("express") ? "Express" :
          deps.includes("fastify") ? "Fastify" :
          deps.includes("nest") || deps.includes("@nestjs/core") ? "NestJS" :
          deps.includes("ts-node") || deps.includes("tsx") ? "TypeScript" :
          null;
        // Script priority order: the order the list should show
        const order = [
          "dev", "develop", "start", "serve", "preview",
          "watch", "hot", "build:watch",
          "build", "compile", "make",
          "test", "test:watch", "vitest", "jest", "e2e",
          "lint", "format", "typecheck", "type-check", "check",
        ];
        const byPriority = (a, b) => {
          const ai = order.indexOf(a);
          const bi = order.indexOf(b);
          const ap = ai >= 0 ? ai : 999;
          const bp = bi >= 0 ? bi : 999;
          if (ap !== bp) return ap - bp;
          return a.localeCompare(b);
        };
        const sorted = [...scripts].sort(byPriority);
        const npm = npmBin(null); // resolve later via probes; here just label
        for (const s of sorted) {
          const fw = framework ? `${framework} • ` : "";
          const label = s === "dev" ? "Dev Server"
            : s === "start" ? "Start"
            : s === "build" ? "Build"
            : s === "test" ? "Tests"
            : s === "lint" ? "Lint"
            : s === "watch" ? "Watch"
            : s === "serve" || s === "preview" ? "Preview"
            : s;
          configs.push({
            kind: "run",
            category: "npm",
            priority: 0,
            name: `${fw}npm run ${s} — ${label}`,
            shortName: `npm run ${s}`,
            cmd: RUNTIME_CMD.npm,
            args: ["run", s],
            cwd: root,
            badge: framework || "npm",
          });
        }
        // bin: direct binary entry in package.json (custom servers)
        if (pkg?.bin && typeof pkg.bin === "string" && pkgName) {
          configs.push({
            kind: "run", category: "npm", priority: 1,
            name: `${pkgName} (package.json bin)`,
            shortName: pkgName,
            cmd: RUNTIME_CMD.npm, args: ["start"], cwd: root, badge: "bin",
          });
        }
      } catch {}
    }
    // ── 2. Makefile ──
    if (has("Makefile") || has("makefile") || has("GNUmakefile")) {
      try {
        const mk = await api.readTextFile(join(has("Makefile") ? "Makefile" : has("GNUmakefile") ? "GNUmakefile" : "makefile"));
        const targets = [...String(mk || "").matchAll(/^([A-Za-z0-9_./%-][A-Za-z0-9_./%-]*)\s*:(?!=)/gm)]
          .map((m) => m[1]).filter((t) => !/^\./.test(t) && !["SUFFIXES", "PHONY", "DEFAULT", "PRECIOUS", "INTERMEDIATE", "SECONDARY", "DELETE_ON_ERROR"].includes(t));
        const ordered = [];
        const pref = ["all", "run", "start", "dev", "serve", "build", "compile", "test", "check", "lint", "clean", "install"];
        for (const p of pref) if (targets.includes(p) && !ordered.includes(p)) ordered.push(p);
        for (const t of targets) if (!ordered.includes(t)) ordered.push(t);
        for (const t of ordered.slice(0, 12)) {
          configs.push({
            kind: "run", category: "make", priority: 10,
            name: `make ${t}`, shortName: `make ${t}`,
            cmd: "make", args: [t], cwd: root, badge: "Make",
          });
        }
      } catch {
        configs.push({
          kind: "run", category: "make", priority: 10,
          name: "make", shortName: "make",
          cmd: "make", args: [], cwd: root, badge: "Make",
        });
      }
    }
    // ── 3. Docker Compose ──
    if (has("docker-compose.yml") || has("docker-compose.yaml") || has("compose.yml") || has("compose.yaml")) {
      configs.push({
        kind: "run", category: "docker", priority: 15,
        name: "Docker Compose — up", shortName: "docker compose up",
        cmd: "docker", args: ["compose", "up"], cwd: root, badge: "Docker",
      });
      configs.push({
        kind: "run", category: "docker", priority: 16,
        name: "Docker Compose — up -d", shortName: "docker compose up -d",
        cmd: "docker", args: ["compose", "up", "-d"], cwd: root, badge: "Docker",
      });
      configs.push({
        kind: "run", category: "docker", priority: 17,
        name: "Docker Compose — down", shortName: "docker compose down",
        cmd: "docker", args: ["compose", "down"], cwd: root, badge: "Docker",
      });
    }
    // ── 4. Taskfile (go-task) / Justfile ──
    if (has("Taskfile.yml") || has("Taskfile.yaml")) {
      configs.push({
        kind: "run", category: "task", priority: 18,
        name: "task — list/run", shortName: "task --list-all",
        cmd: "task", args: ["--list-all"], cwd: root, badge: "Task",
      });
    }
    if (has("Justfile") || has("justfile")) {
      configs.push({
        kind: "run", category: "just", priority: 19,
        name: "just — list recipes", shortName: "just --list",
        cmd: "just", args: ["--list"], cwd: root, badge: "Just",
      });
    }
    // ── 5. .NET / C# ──
    if (hasExt(".csproj") || hasExt(".sln")) {
      configs.push({
        kind: "run", category: "dotnet", priority: 20,
        name: ".NET — run", shortName: "dotnet run",
        cmd: "dotnet", args: ["run"], cwd: root, badge: ".NET",
      });
      configs.push({
        kind: "run", category: "dotnet", priority: 21,
        name: ".NET — build", shortName: "dotnet build",
        cmd: "dotnet", args: ["build"], cwd: root, badge: ".NET",
      });
      configs.push({
        kind: "run", category: "dotnet", priority: 22,
        name: ".NET — test", shortName: "dotnet test",
        cmd: "dotnet", args: ["test"], cwd: root, badge: ".NET",
      });
      configs.push({
        kind: "run", category: "dotnet", priority: 23,
        name: ".NET — watch", shortName: "dotnet watch run",
        cmd: "dotnet", args: ["watch", "run"], cwd: root, badge: ".NET",
      });
    }
    // ── 6. Rust / Cargo ──
    if (has("Cargo.toml")) {
      configs.push({
        kind: "run", category: "cargo", priority: 30,
        name: "Cargo — run", shortName: "cargo run",
        cmd: "cargo", args: ["run"], cwd: root, badge: "Rust",
      });
      configs.push({
        kind: "run", category: "cargo", priority: 31,
        name: "Cargo — build", shortName: "cargo build",
        cmd: "cargo", args: ["build"], cwd: root, badge: "Rust",
      });
      configs.push({
        kind: "run", category: "cargo", priority: 32,
        name: "Cargo — test", shortName: "cargo test",
        cmd: "cargo", args: ["test"], cwd: root, badge: "Rust",
      });
      configs.push({
        kind: "run", category: "cargo", priority: 33,
        name: "Cargo — check", shortName: "cargo check",
        cmd: "cargo", args: ["check"], cwd: root, badge: "Rust",
      });
      configs.push({
        kind: "run", category: "cargo", priority: 34,
        name: "Cargo — watch", shortName: "cargo watch -x run",
        cmd: "cargo", args: ["watch", "-x", "run"], cwd: root, badge: "Rust",
      });
    }
    // ── 7. Go ──
    if (has("go.mod")) {
      configs.push({
        kind: "run", category: "go", priority: 40,
        name: "Go — run .", shortName: "go run .",
        cmd: "go", args: ["run", "."], cwd: root, badge: "Go",
      });
      configs.push({
        kind: "run", category: "go", priority: 41,
        name: "Go — build", shortName: "go build",
        cmd: "go", args: ["build"], cwd: root, badge: "Go",
      });
      configs.push({
        kind: "run", category: "go", priority: 42,
        name: "Go — test ./...", shortName: "go test ./...",
        cmd: "go", args: ["test", "./..."], cwd: root, badge: "Go",
      });
      configs.push({
        kind: "run", category: "go", priority: 43,
        name: "Go — vet", shortName: "go vet ./...",
        cmd: "go", args: ["vet", "./..."], cwd: root, badge: "Go",
      });
    }
    // ── 8. Python entries ──
    if (has("requirements.txt") || has("pyproject.toml") || has("setup.py") || has("manage.py") || has("main.py") || has("app.py") || hasExt(".py")) {
      const py = RUNTIME_CMD.python;
      const pyFiles = [...lower].filter((f) => f.endsWith(".py") && !/^(test_|_test|tests?)/.test(f));
      const prefEntries = ["manage.py", "main.py", "app.py", "server.py", "run.py", "wsgi.py", "asgi.py"];
      const seen = new Set();
      for (const f of prefEntries) {
        if (lower.has(f) && !seen.has(f)) {
          seen.add(f);
          const rn = real(f);
          if (f === "manage.py") {
            configs.push({
              kind: "run", category: "python", priority: 50,
              name: "Django — runserver", shortName: "python manage.py runserver",
              cmd: py, args: [join(rn), "runserver"], cwd: root, badge: "Django",
            });
            configs.push({
              kind: "run", category: "python", priority: 51,
              name: "Django — migrations", shortName: "python manage.py migrate",
              cmd: py, args: [join(rn), "migrate"], cwd: root, badge: "Django",
            });
            configs.push({
              kind: "run", category: "python", priority: 52,
              name: "Django — shell", shortName: "python manage.py shell",
              cmd: py, args: [join(rn), "shell"], cwd: root, badge: "Django",
            });
          } else {
            configs.push({
              kind: "run", category: "python", priority: 50,
              name: `Python — ${rn}`, shortName: `${py} ${rn}`,
              cmd: py, args: [join(rn)], cwd: root, badge: "Python",
            });
          }
        }
      }
      // Flask detect
      if (has("pyproject.toml")) {
        try {
          const t = String(await api.readTextFile(join("pyproject.toml")) || "");
          if (/flask/i.test(t) && !configs.some((c) => c.badge === "Flask")) {
            configs.push({
              kind: "run", category: "python", priority: 50,
              name: "Flask — dev server", shortName: "flask run --debug",
              cmd: py, args: ["-m", "flask", "run", "--debug"], cwd: root, badge: "Flask",
            });
          }
          if (/fastapi/i.test(t) && !configs.some((c) => c.badge === "FastAPI")) {
            configs.push({
              kind: "run", category: "python", priority: 50,
              name: "FastAPI — uvicorn", shortName: "uvicorn app:app --reload",
              cmd: py, args: ["-m", "uvicorn", "app:app", "--reload"], cwd: root, badge: "FastAPI",
            });
          }
        } catch {}
      }
      if (has("requirements.txt")) {
        configs.push({
          kind: "run", category: "python", priority: 55,
          name: "pip — install deps", shortName: "pip install -r requirements.txt",
          cmd: py, args: ["-m", "pip", "install", "-r", "requirements.txt"], cwd: root, badge: "pip",
        });
      }
      if (has("pyproject.toml")) {
        configs.push({
          kind: "run", category: "python", priority: 56,
          name: "pip — editable install", shortName: "pip install -e .",
          cmd: py, args: ["-m", "pip", "install", "-e", "."], cwd: root, badge: "pip",
        });
      }
      // Remaining .py files (top 5)
      let extra = 0;
      for (const f of pyFiles) {
        if (seen.has(f)) continue;
        if (extra >= 5) break;
        seen.add(f); extra++;
        const rn = real(f);
        configs.push({
          kind: "run", category: "python", priority: 58,
          name: `Python — ${rn}`, shortName: `${py} ${rn}`,
          cmd: py, args: [join(rn)], cwd: root, badge: "Python",
        });
      }
    }
    // ── 9. Ruby ──
    if (has("rakefile") || has("gemfile") || hasExt(".gemspec") || hasExt(".rb")) {
      if (has("rakefile")) {
        configs.push({
          kind: "run", category: "ruby", priority: 60,
          name: "Rake — default", shortName: "rake",
          cmd: "rake", args: [], cwd: root, badge: "Ruby",
        });
      }
      if (has("gemfile")) {
        configs.push({
          kind: "run", category: "ruby", priority: 61,
          name: "Bundler — install", shortName: "bundle install",
          cmd: "bundle", args: ["install"], cwd: root, badge: "Ruby",
        });
      }
      const rbEntries = ["main.rb", "app.rb", "server.rb", "config.ru"];
      for (const f of rbEntries) {
        if (lower.has(f)) {
          configs.push({
            kind: "run", category: "ruby", priority: 62,
            name: `Ruby — ${real(f)}`, shortName: `ruby ${f}`,
            cmd: "ruby", args: [join(real(f))], cwd: root, badge: "Ruby",
          });
        }
      }
      // Rails detect
      if (has("config.ru") && (lower.has("gemfile"))) {
        try {
          const g = String(await api.readTextFile(join("Gemfile")) || "");
          if (/rails/i.test(g)) {
            configs.push({
              kind: "run", category: "ruby", priority: 60,
              name: "Rails — server", shortName: "rails server",
              cmd: "rails", args: ["server"], cwd: root, badge: "Rails",
            });
          }
        } catch {}
      }
    }
    // ── 10. PHP / Laravel / Composer ──
    if (has("composer.json") || hasExt(".php")) {
      if (has("artisan")) {
        configs.push({
          kind: "run", category: "php", priority: 70,
          name: "Laravel — serve", shortName: "php artisan serve",
          cmd: "php", args: ["artisan", "serve"], cwd: root, badge: "Laravel",
        });
        configs.push({
          kind: "run", category: "php", priority: 71,
          name: "Laravel — migrate", shortName: "php artisan migrate",
          cmd: "php", args: ["artisan", "migrate"], cwd: root, badge: "Laravel",
        });
      }
      if (has("composer.json")) {
        try {
          const c = JSON.parse(String(await api.readTextFile(join("composer.json")) || "{}"));
          const scripts = c?.scripts && typeof c.scripts === "object" ? Object.keys(c.scripts) : [];
          for (const s of scripts.slice(0, 8)) {
            configs.push({
              kind: "run", category: "php", priority: 75,
              name: `Composer — ${s}`, shortName: `composer ${s}`,
              cmd: "composer", args: [s], cwd: root, badge: "Composer",
            });
          }
        } catch {}
        configs.push({
          kind: "run", category: "php", priority: 76,
          name: "Composer — install", shortName: "composer install",
          cmd: "composer", args: ["install"], cwd: root, badge: "Composer",
        });
      }
      if (!configs.some((c) => c.category === "php")) {
        configs.push({
          kind: "run", category: "php", priority: 77,
          name: "PHP — dev server :8000", shortName: "php -S 127.0.0.1:8000 -t .",
          cmd: "php", args: ["-S", "127.0.0.1:8000", "-t", "."], cwd: root, badge: "PHP",
        });
      }
    }
    // ── 11. Dart / Flutter ──
    if (has("pubspec.yaml")) {
      try {
        const p = String(await api.readTextFile(join("pubspec.yaml")) || "");
        const isFlutter = /^name\s*:\s*flutter\b/m.test(p) || /sdk\s*:\s*flutter/m.test(p) || /flutter\.sdk/m.test(p);
        if (isFlutter) {
          configs.push({
            kind: "run", category: "dart", priority: 80,
            name: "Flutter — run", shortName: "flutter run",
            cmd: "flutter", args: ["run"], cwd: root, badge: "Flutter",
          });
          configs.push({
            kind: "run", category: "dart", priority: 81,
            name: "Flutter — test", shortName: "flutter test",
            cmd: "flutter", args: ["test"], cwd: root, badge: "Flutter",
          });
          configs.push({
            kind: "run", category: "dart", priority: 82,
            name: "Flutter — pub get", shortName: "flutter pub get",
            cmd: "flutter", args: ["pub", "get"], cwd: root, badge: "Flutter",
          });
        } else {
          configs.push({
            kind: "run", category: "dart", priority: 80,
            name: "Dart — run", shortName: "dart run",
            cmd: "dart", args: ["run"], cwd: root, badge: "Dart",
          });
          configs.push({
            kind: "run", category: "dart", priority: 81,
            name: "Dart — test", shortName: "dart test",
            cmd: "dart", args: ["test"], cwd: root, badge: "Dart",
          });
          configs.push({
            kind: "run", category: "dart", priority: 82,
            name: "Dart — pub get", shortName: "dart pub get",
            cmd: "dart", args: ["pub", "get"], cwd: root, badge: "Dart",
          });
        }
      } catch {}
    }
    // ── 12. Java — Gradle / Maven / Spring ──
    if (has("build.gradle") || has("build.gradle.kts") || has("pom.xml")) {
      if (has("gradlew") || has("gradlew.bat")) {
        const g = isWin ? "gradlew.bat" : "./gradlew";
        configs.push({
          kind: "run", category: "java", priority: 90,
          name: "Gradle (wrapper) — run", shortName: `${g} run`,
          cmd: g, args: ["run"], cwd: root, badge: "Gradle",
        });
        configs.push({
          kind: "run", category: "java", priority: 91,
          name: "Gradle (wrapper) — build", shortName: `${g} build`,
          cmd: g, args: ["build"], cwd: root, badge: "Gradle",
        });
        configs.push({
          kind: "run", category: "java", priority: 92,
          name: "Gradle (wrapper) — test", shortName: `${g} test`,
          cmd: g, args: ["test"], cwd: root, badge: "Gradle",
        });
        configs.push({
          kind: "run", category: "java", priority: 93,
          name: "Gradle (wrapper) — bootRun", shortName: `${g} bootRun`,
          cmd: g, args: ["bootRun"], cwd: root, badge: "Spring",
        });
      } else if (has("build.gradle") || has("build.gradle.kts")) {
        configs.push({
          kind: "run", category: "java", priority: 90,
          name: "Gradle — run", shortName: "gradle run",
          cmd: "gradle", args: ["run"], cwd: root, badge: "Gradle",
        });
        configs.push({
          kind: "run", category: "java", priority: 93,
          name: "Gradle — bootRun", shortName: "gradle bootRun",
          cmd: "gradle", args: ["bootRun"], cwd: root, badge: "Spring",
        });
      } else if (has("mvnw") || has("mvnw.cmd")) {
        const m = isWin ? "mvnw.cmd" : "./mvnw";
        configs.push({
          kind: "run", category: "java", priority: 90,
          name: "Maven (wrapper) — spring-boot:run", shortName: `${m} spring-boot:run`,
          cmd: m, args: ["spring-boot:run"], cwd: root, badge: "Spring",
        });
        configs.push({
          kind: "run", category: "java", priority: 91,
          name: "Maven (wrapper) — test", shortName: `${m} test`,
          cmd: m, args: ["test"], cwd: root, badge: "Maven",
        });
      } else {
        configs.push({
          kind: "run", category: "java", priority: 90,
          name: "Maven — spring-boot:run", shortName: "mvn spring-boot:run",
          cmd: "mvn", args: ["spring-boot:run"], cwd: root, badge: "Spring",
        });
        configs.push({
          kind: "run", category: "java", priority: 91,
          name: "Maven — test", shortName: "mvn test",
          cmd: "mvn", args: ["test"], cwd: root, badge: "Maven",
        });
      }
    }
    // ── 13. ESLint / Prettier / TS — standalone (if config files exist) ──
    if (has(".eslintrc.js") || has(".eslintrc.cjs") || has(".eslintrc.json") || has("eslint.config.js") || has("eslint.config.mjs")) {
      configs.push({
        kind: "run", category: "tools", priority: 200,
        name: "ESLint — fix all", shortName: "eslint . --fix",
        cmd: "npx", args: ["eslint", ".", "--fix"], cwd: root, badge: "ESLint",
      });
    }
    if (has(".prettierrc") || has(".prettierrc.js") || has(".prettierrc.json") || has("prettier.config.js")) {
      configs.push({
        kind: "run", category: "tools", priority: 201,
        name: "Prettier — write all", shortName: "prettier --write .",
        cmd: "npx", args: ["prettier", "--write", "."], cwd: root, badge: "Prettier",
      });
    }
    // ── 14. Static Live Server — last (if nothing else matched) ──
    if (has("index.html")) {
      configs.push({
        kind: "live", category: "static", priority: 500,
        name: "Live Server — index.html", shortName: "Live Server",
        file: join(real("index.html")), cwd: root, badge: "HTML",
      });
    }
    const htmls = [...lower].filter((f) => f.endsWith(".html") && f !== "index.html").slice(0, 5);
    for (const h of htmls) {
      configs.push({
        kind: "live", category: "static", priority: 501,
        name: `Live Server — ${real(h)}`, shortName: `Live Server ${h}`,
        file: join(real(h)), cwd: root, badge: "HTML",
      });
    }
    // Sort by priority, dedupe by shortName (don't repeat the same command)
    const seenShort = new Set();
    const out = [];
    for (const c of configs.sort((a, b) => (a.priority ?? 999) - (b.priority ?? 999))) {
      const k = `${c.category || "x"}:${c.shortName || c.name}`;
      if (seenShort.has(k)) continue;
      seenShort.add(k);
      out.push(c);
    }
    return out;
  } catch { return configs; }
}
const dirName = (p) => {
  const s = String(p || "");
  const i = Math.max(s.lastIndexOf("/"), s.lastIndexOf("\\"));
  return i > 0 ? s.slice(0, i) : "";
};

// ── Active editor file discovery ───────────────────────────────────────────
// The Run panel is often the ACTIVE tabset itself, so looking only at
// getActiveTabset() returns the panel (no filePath) and Run says "Nothing to
// run". Scan every tabset for a selected editor tab, then fall back to the
// shared "last active editor" path (survives the editor being unmounted).
const findActiveEditorFile = () => {
  try {
    const m = window.__flexModel?.current;
    if (m) {
      const sel = m.getActiveTabset?.()?.getSelectedNode?.();
      const fp = sel?.getConfig?.()?.filePath;
      if (fp) return fp;
      let found = null;
      try {
        m.visitNodes?.((n) => {
          if (found) return;
          try {
            if (n.getType?.() !== "tab" || n.getComponent?.() !== "editor") return;
            // Prefer the selected tab of its own tabset.
            const parent = n.getParent?.();
            if (parent?.getSelectedNode?.() !== n) return;
            const p = n.getConfig?.()?.filePath;
            if (p) found = p;
          } catch {}
        });
      } catch {}
      if (found) return found;
    }
  } catch {}
  try { return getActiveEditorPath() || null; } catch { return null; }
};
const extOf = (p) => {
  const b = baseName(p);
  const i = b.lastIndexOf(".");
  return i >= 0 ? b.slice(i).toLowerCase() : "";
};
// ── Runtime errors → Problems panel ───────────────────────────────────────
// Extract a Python traceback / Node stack / Java frame from the tail of a failed
// run and send it to `codemirror:diagnostics` (origin:"runtime"). The Problems panel keeps
// these in a separate bucket from editor lint. runFile = the file that ran
// (current-file runs) — bare Java filenames resolve against it.
const parseRuntimeDiagnostics = (text, runFile) => {
  const found = [];
  try {
    const t = String(text || "");
    if (!t) return found;
    // — Python: Traceback … File "abs", line N … ValueError: msg —
    if (/Traceback \(most recent call last\)/.test(t)) {
      const frames = [...t.matchAll(/File "([^"]+)", line (\d+)(?:, in (\S+))?/g)];
      const lines = t.split("\n").map((l) => l.trim()).filter(Boolean);
      const exc = [...lines].reverse().find((l) => !/^(Traceback|File "|[\^~]+$)/.test(l) && /(Error|Exception|assert|raise\b)/i.test(l))
        || lines[lines.length - 1] || "Runtime error";
      if (frames.length) {
        const last = frames[frames.length - 1];
        const at = last[3] && last[3] !== "<module>" ? ` in ${last[3]}` : "";
        found.push({
          path: last[1],
          markers: [{
            path: last[1],
            message: `${String(exc).slice(0, 300)}${at}`,
            severity: 8,
            startLineNumber: parseInt(last[2], 10) || 1,
            startColumn: 1,
            source: "Python",
          }],
          origin: "runtime",
        });
        return found;
      }
    }
    // — Node.js: Error: msg … at fn (D:\x\app.js:10:15) —
    const nl = t.split("\n");
    const head = (nl.find((l) => /^\s*(Error|.*Error|Exception)\s*:/i.test(l)) || nl.find((l) => l.trim()) || "Runtime error").trim().slice(0, 300);
    for (const l of nl) {
      const m = l.match(/at\s+(?:.+?\s+\()?((?:[A-Za-z]:[\\/]|\/)[^()\s]+?\.(?:js|mjs|cjs|jsx|ts|tsx|mts|cts)):(\d+):(\d+)\)?/);
      if (m && !/node:internal|node_modules[\\/]/i.test(m[1])) {
        found.push({
          path: m[1],
          markers: [{
            path: m[1], message: head, severity: 8,
            startLineNumber: parseInt(m[2], 10) || 1,
            startColumn: parseInt(m[3], 10) || 1,
            source: "Node",
          }],
          origin: "runtime",
        });
        return found;
      }
    }
    // — Java: at com.Foo.main(Foo.java:12) — join the bare filename to runFile —
    if (runFile) {
      const jm = t.match(/at\s+[\w.$]+\(([\w-]+\.java):(\d+)\)/);
      const base = baseName(runFile);
      if (jm && jm[1].toLowerCase() === String(base || "").toLowerCase()) {
        const jhead = (nl.find((l) => /(Exception|Error)/.test(l)) || "Runtime error").trim().slice(0, 300);
        found.push({
          path: runFile,
          markers: [{
            path: runFile, message: jhead, severity: 8,
            startLineNumber: parseInt(jm[2], 10) || 1, startColumn: 1,
            source: "Java",
          }],
          origin: "runtime",
        });
        return found;
      }
    }
  } catch {}
  return found;
};


const RunPanel = () => {
  const [projectRoot, setProjectRoot] = useState(() => {
    try { return window.__currentProjectPath || null; } catch { return null; }
  });
  const [activeFile, setActiveFile] = useState(null);
  const [probes, setProbes] = useState(null); // { node, python, ... } | null
  const [npmScripts, setNpmScripts] = useState([]);
  const [customs, setCustoms] = useState(() => loadJson(lsKey(null), []));
  const [selected, setSelected] = useState("__current__");
  // MULTIPLE AUTO configs — detectAutoConfig now returns an array
  const [autos, setAutos] = useState([]); // [{ id, name, kind, cmd, args, cwd, badge, category }, ...]
  const autosRef = useRef([]);
  autosRef.current = autos;
  // MULTIPLE RUNS — Map-like plain object so React re-renders on update
  const [runs, setRuns] = useState({}); // { [runId]: { runId, label, startedAt, cwd, file, exitCode?, ms?, endedAt? } }
  const [activeRunId, setActiveRunId] = useState(null); // which run is shown in the console
  const runsRef = useRef({});
  runsRef.current = runs;
  const activeRunIdRef = useRef(null);
  activeRunIdRef.current = activeRunId;
  // Per-run terminal buffer: keep each run's output string in a buffer;
  // on tab switch, refill xterm from the buffer.
  const runBuffersRef = useRef({}); // { [runId]: string }
  // Last seen runId for per-run state (browser open, etc.)
  const runBrowserRef = useRef({}); // { [runId]: true }
  const runLastCwdRef = useRef({}); // { [runId]: cwd }

  const [history, setHistory] = useState(() => loadJson(histKey(null), []));
  const [err, setErr] = useState(null);
  const [showAdd, setShowAdd] = useState(false);
  const [form, setForm] = useState({ name: "", cmd: "", args: "", cwd: "" });
  const rootRef = useRef(projectRoot);
  rootRef.current = projectRoot;
  // Fresh values inside the doRun callback (to avoid stale closures)
  const probesRef = useRef(null);
  probesRef.current = probes;
  const activeFileRef = useRef(activeFile);
  activeFileRef.current = activeFile;
  const projectRootRef = useRef(projectRoot);
  projectRootRef.current = projectRoot;
  // xterm console refs
  const termWrapRef = useRef(null);
  const termRef = useRef(null);
  const fitRef = useRef(null);
  // Project config detection (npm scripts + auto-detect) finished for the
  // current project. Titlebar Run requests wait for this so the first auto
  // command (npm run dev / …) is not missed on a cold start.
  const configsReadyRef = useRef(false);

  // FlexLayout unmounts hidden tabs, so this flag tells the titlebar Run
  // button whether a mounted Run panel can handle Stop (run:stopCurrent).
  useEffect(() => {
    try { window.__ibxRunPanelMounted = true; } catch {}
    return () => { try { window.__ibxRunPanelMounted = false; } catch {} };
  }, []);

  // Keep the panel bound to the project the rest of the IDE is on. A project
  // switch can leave a reused/hidden Run panel with the old root + old autos;
  // pending runs must wait until detection re-runs for the new root.
  const syncProjectRoot = useCallback(() => {
    let live = null;
    try { live = window.__currentProjectPath || null; } catch {}
    if (live !== projectRootRef.current) {
      projectRootRef.current = live;
      configsReadyRef.current = false;
      setProjectRoot(live);
      return false;
    }
    return true;
  }, []);

  const out = useCallback((msg, level) => {
    try { window.__outputLog?.("Run", msg, level || "info"); } catch {}
  }, []);

  // ── Project + active file tracking ──────────────────────────────────────
  useEffect(() => {
    const syncRoot = () => { try { setProjectRoot(window.__currentProjectPath || null); } catch {} };
    const onOpen = (e) => {
      try {
        const p = e?.detail?.path ?? e?.detail?.filePath;
        if (p) { setActiveFile(p); return; }
      } catch {}
      syncRoot();
    };
    const onClose = () => { setProjectRoot(null); };
    const activePoll = () => {
      const fp = findActiveEditorFile();
      if (fp) setActiveFile((prev) => (prev === fp ? prev : fp));
    };
    const onFileActivated = (e) => {
      const p = e?.detail?.path;
      if (p) setActiveFile(p);
      else activePoll();
    };
    syncRoot();
    activePoll();
    window.addEventListener("project:opened", onOpen);
    window.addEventListener("project:closed", onClose);
    window.addEventListener("open-file-in-editor", onOpen);
    window.addEventListener("open-file-in-new-editor-tab", onOpen);
    window.addEventListener("editor:fileActivated", onFileActivated);
    const iv1 = setInterval(syncRoot, 3000);
    const iv2 = setInterval(activePoll, 2000);
    return () => {
      window.removeEventListener("project:opened", onOpen);
      window.removeEventListener("project:closed", onClose);
      window.removeEventListener("open-file-in-editor", onOpen);
      window.removeEventListener("open-file-in-new-editor-tab", onOpen);
      window.removeEventListener("editor:fileActivated", onFileActivated);
      clearInterval(iv1);
      clearInterval(iv2);
    };
  }, []);

  // ── Probes (runtimes) ───────────────────────────────────────────────────
  const refreshProbes = useCallback(async () => {
    try {
      const r = await window.electronAPI?.runProbes?.();
      if (r && typeof r === "object") setProbes(r);
    } catch {}
  }, []);
  useEffect(() => { refreshProbes(); }, [refreshProbes]);

  // ── mise fallback refs/helpers ──────────────────────────────────────
  // Missing runtime → `mise install <tool>` (progress in xterm, stoppable)
  // → retry wrapped as `mise x -- <cmd>`. The success path never touches
  // mise — it only helps on failure.
  const pendingExitRef = useRef(null); // { runId, resolve } — chained setup steps
  const refreshProbesRef = useRef(null);
  const spawnRunRef = useRef(null);
  useEffect(() => {
    refreshProbesRef.current = refreshProbes;
  });

  const waitRunExit = useCallback((runId) => new Promise((resolve) => {
    pendingExitRef.current = { runId, resolve };
  }), []);

  // Multi-run helpers — immutably add / update / remove run in runs object
  const addRun = (info) => {
    const id = String(info.runId);
    setRuns((prev) => ({ ...prev, [id]: { ...info, runId: id } }));
    runBuffersRef.current[id] = "";
    // Clear the browser-open flag for a new run (open a browser tab once on the first URL in output)
    runBrowserRef.current[id] = false;
    // New run → make it the visible console tab. Rehydrated runs pass
    // activate:false so a remount doesn't steal the user's selected tab.
    setActiveRunId((cur) => (info.activate === false ? (cur || id) : id));
  };
  const updateRun = (id, patch) => {
    id = String(id);
    setRuns((prev) => prev[id] ? { ...prev, [id]: { ...prev[id], ...patch } } : prev);
  };
  const removeRun = (id) => {
    id = String(id);
    setRuns((prev) => {
      const next = { ...prev };
      delete next[id];
      return next;
    });
    // Active id was this one → switch to another (first remaining)
    setActiveRunId((cur) => {
      if (cur !== id) return cur;
      const remaining = Object.keys(runsRef.current).filter((k) => k !== id);
      return remaining[0] || null;
    });
    try { delete runBuffersRef.current[id]; } catch {}
    try { delete runBrowserRef.current[id]; } catch {}
    try { delete runLastCwdRef.current[id]; } catch {}
  };
  const switchRunTab = (id) => {
    setActiveRunId(id);
    const term = termRef.current;
    if (!term) return;
    try {
      term.clear();
      const buf = runBuffersRef.current[id] || "";
      if (buf) term.write(buf);
    } catch {}
  };
  const writeTermForRun = (runId, data) => {
    const str = typeof data === "string" ? data : String(data ?? "");
    // Save to the buffer FIRST (so the remainder survives in the buffer even if the write fails)
    try {
      const prev = runBuffersRef.current[runId] || "";
      // Cap the buffer at 4MB per run (avoid memory bloat)
      const next = prev.length > 4 * 1024 * 1024
        ? prev.slice(-3 * 1024 * 1024) + str
        : prev + str;
      runBuffersRef.current[runId] = next;
    } catch {}
    if (String(activeRunIdRef.current) === String(runId)) {
      try { termRef.current?.write(str); } catch {}
    }
  };

  // Rehydrate runs that are still alive in main when this panel (re)mounts.
  // FlexLayout unmounts hidden tabs, so the local runs map is lost while the
  // PTYs keep running — without this the panel looks idle and Stop is a no-op.
  useEffect(() => {
    let dead = false;
    (async () => {
      try {
        const list = await window.electronAPI?.runList?.();
        if (dead || !Array.isArray(list)) return;
        for (const r of list) {
          if (!r?.runId) continue;
          addRun({
            runId: r.runId,
            label: r.label || String(r.runId),
            startedAt: r.startedAt || Date.now(),
            cwd: null,
            file: null,
            activate: false,
          });
        }
      } catch {}
    })();
    return () => { dead = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const miseInstallAndRespawn = useCallback(async ({ tool, cmd, args, cwd, label, file }) => {
    const api = window.electronAPI;
    const rootBefore = projectRootRef.current || null;
    try {
      let ens = null;
      try { ens = await api?.miseEnsure?.(); } catch (e) { ens = { ok: false, error: e?.message || String(e) }; }
      if (!ens?.ok || !ens?.bin) {
        const msg = `mise unavailable — cannot auto-install ${tool}${ens?.error ? `: ${ens.error}` : ""}`;
        setErr(msg);
        try { out(msg, "error"); } catch {}
        return false;
      }
      const bin = ens.bin;
      try { await api?.miseTrust?.(cwd); } catch {}
      const runId = `run-mise-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
      const banner = `\x1b[33m[mise] installing ${tool}…\x1b[0m\r\n`;
      writeTermForRun(runId, banner);
      try { out(`[mise] installing ${tool}…`); } catch {}
      addRun({ runId, label: `mise install ${tool}`, startedAt: Date.now(), cwd: cwd || null, file: file || null });
      let res = null;
      try { res = await api?.runStart?.({ runId, cmd: bin, args: ["install", tool], cwd, label: `mise install ${tool}` }); } catch (e) { res = { ok: false, error: e?.message || String(e) }; }
      if (!res?.ok) {
        removeRun(runId);
        const msg = `mise install could not start: ${res?.error || "unknown"}`;
        setErr(msg);
        try { out(msg, "error"); } catch {}
        return false;
      }
      const code = await waitRunExit(runId);
      // Don't respawn in the old project if the project switched in between
      try {
        if ((projectRootRef.current || null) !== rootBefore) return false;
      } catch {}
      if (Number(code) !== 0) {
        const msg = `mise install ${tool} failed (exit ${code}) — check output above`;
        setErr(msg);
        try { out(msg, "error"); } catch {}
        try { setHistory((prev) => [{ label: `mise install ${tool}`, code: Number(code), ms: 0, at: Date.now() }, ...prev].slice(0, HIST_MAX)); } catch {}
        return false;
      }
      try { await refreshProbesRef.current?.(); } catch {}
      const doneBanner = `\x1b[90m[mise] ${tool} ready — running via mise\x1b[0m\r\n`;
      writeTermForRun(runId, doneBanner);
      if (spawnRunRef.current) {
        return await spawnRunRef.current(
          { cmd: bin, args: ["x", "--", cmd, ...(args || [])], cwd, label: `${label} (via mise)`, file },
          { allowMise: false }
        );
      }
      return false;
    } catch (e) {
      setErr(e?.message || String(e));
      return false;
    }
  }, [out, waitRunExit]);

  // Missing-runtime file (current-file flow) → build a runner from patched probes
  // (extract cmd/args), then the mise chain. Unknown tool → false (old error).
  const tryMiseForFile = useCallback(async (file, miss) => {
    try {
      const clean = String(miss || "").toLowerCase().replace(/\.(exe|cmd|bat)$/, "");
      const tool = MISE_TOOL[clean];
      if (!tool || !file) return false;
      const patched = { ...(probesRef.current || {}), [clean]: "__mise__" };
      const fb2 = buildRunnerForFile(file, patched);
      if (!fb2?.ok || !fb2.cmd) return false;
      const bin = clean;
      const cmd = String(fb2.cmd).split("__mise__").join(bin);
      const args = (fb2.args || []).map((a) => String(a).split("__mise__").join(bin));
      const cwd = (typeof dirName === "function" ? dirName(file) : null) || projectRootRef.current;
      const label = `Current File — ${baseName(file)}`;
      await miseInstallAndRespawn({ tool, cmd, args, cwd, label, file });
      return true; // took over (also set the error itself on failure)
    } catch { return false; }
  }, [out, miseInstallAndRespawn]);

  const spawnRun = useCallback(async ({ cmd, args, cwd, label, file }, opts) => {
    const allowMise = !opts || opts.allowMise !== false;
    setErr(null);
    try {
      // IMPORTANT: NEVER auto-kill the old run — multiple runs are allowed!
      // (The user stops it manually via Stop on the tab.)
      const runId = `run-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
      const cmdLine = `\x1b[90m$ ${cmd} ${(args || []).join(" ")}\x1b[0m\r\n`;
      writeTermForRun(runId, cmdLine);
      runLastCwdRef.current = cwd || null;
      // Keep the file too so runtime errors link to the file on exit in Problems.
      addRun({ runId, label, startedAt: Date.now(), cwd: cwd || null, file: file || null });
      // Open the Output panel + bring its channel to "Run" (otherwise logs stay hidden in App).
      try { window.dispatchEvent(new CustomEvent("add-output-panel", { detail: { channel: "Run" } })); } catch {}
      try { window.dispatchEvent(new CustomEvent("output:switchChannel", { detail: { channel: "Run" } })); } catch {}
}
      out(`—— ${label} ——`);
      const res = await window.electronAPI?.runStart?.({ runId, cmd, args: args || [], cwd, label });
      if (!res?.ok) {
        // Spawn failed + the binary may come from mise → install and retry.
        const tool = allowMise ? miseToolFor(cmd) : null;
        if (tool) {
          // NOTE: spawn failed — drop this new runId so the mise one can create fresh
          removeRun(runId);
          return await miseInstallAndRespawn({ tool, cmd, args: args || [], cwd, label, file });
        }
        updateRun(runId, { endedAt: Date.now(), exitCode: -1 });
        // Also report detected runtimes so the "py vs python" confusion clears immediately.
        let det = "";
        try {
          const p = probesRef.current;
          det = !p
            ? " (still detecting runtimes — press ↻)"
            : ` (detected: python=${p.python ? `${p.python} via ${p.pythonCmd || "?"}` : "MISSING"}, node=${p.node || "MISSING"})`;
        } catch {}
        const hint = /Could not start/i.test(res?.error || "")
          ? `${res?.error} — is "${cmd}" installed and on PATH?${det}`
          : (res?.error || "Could not start");
        setErr(hint);
        out(`FAILED: ${hint}`, "error");
        setHistory((prev) => [{ label, code: -1, ms: 0, at: Date.now() }, ...prev].slice(0, HIST_MAX));
        return false;
      }
      return true;
    } catch (e) {
      setErr(e?.message || String(e));
      return false;
    }
  }, [out, miseInstallAndRespawn]);
  useEffect(() => { spawnRunRef.current = spawnRun; });

  // ── npm scripts + persisted customs/history per project ─────────────────
  useEffect(() => {
    let dead = false;
    configsReadyRef.current = false;
    (async () => {
      try {
        setCustoms(loadJson(lsKey(projectRoot), []));
        setHistory(loadJson(histKey(projectRoot), []));
      } catch {}
      if (!projectRoot) {
        if (!dead) {
          setNpmScripts([]);
          setAutos([]);
          configsReadyRef.current = true; // nothing to detect — runs may proceed
        }
        return;
      }
      try {
        const pkgPath = `${projectRoot.replace(/[\\/]+$/, "")}/package.json`;
        const text = await window.electronAPI?.readTextFile?.(pkgPath);
        if (dead) return;
        const pkg = JSON.parse(text || "{}");
        const scripts = pkg?.scripts && typeof pkg.scripts === "object" ? Object.keys(pkg.scripts) : [];
        setNpmScripts(scripts);
      } catch { if (!dead) setNpmScripts([]); }
      try {
        const arr = await detectAutoConfig(projectRoot);
        // Give every auto config a unique id so the dropdown/react select works
        const withIds = Array.isArray(arr) ? arr.map((a, i) => ({
          ...a,
          id: `auto:${a.category || "x"}:${(a.shortName || a.name || i).replace(/[^A-Za-z0-9_-]/g, "_")}:${i}`,
        })) : [];
        if (!dead) setAutos(withIds);
      } catch { if (!dead) setAutos([]); }
      if (!dead) configsReadyRef.current = true;
    })();
    return () => { dead = true; };
  }, [projectRoot]);

  useEffect(() => { saveJson(lsKey(projectRoot), customs); }, [customs, projectRoot]);
  useEffect(() => { saveJson(histKey(projectRoot), history); }, [history, projectRoot]);

  // Default selection: select the first AUTO command (priority sorted).
  // Never disturb the user's explicit choice (npm/custom/previous selection).
  useEffect(() => {
    setSelected((s) => {
      // If the user already explicitly picked a specific auto/npm/custom → keep it
      if (s && s !== "__current__" && !s.startsWith("__auto_")) return s;
      if (autos && autos.length) return autos[0].id;
      return "__current__";
    });
  }, [autos]);

  // ── Engine events → buffer + active xterm + Output panel ────────────────
  // Per-run routing: store each run's data in its buffer + show in xterm if it is the active tab.
  useEffect(() => {
    const onData = ({ runId, data }) => {
      try {
        const id = String(runId);
        // Don't filter by runningRef anymore — save ALL runs' data,
        // truncate if the buffer grows too large.
        writeTermForRun(id, data);
        const clean = stripAnsi(data);
        // URL detect: separate flag per run (open the browser on the first URL)
        if (!runBrowserRef.current[id]) {
          const browserUrl = clean.match(/https?:\/\/(?:localhost|127\.0\.0\.1)(?::\d+)?(?:\/[^\s\u001b]*)?/i)?.[0];
          if (browserUrl) {
            runBrowserRef.current[id] = true;
            window.dispatchEvent(new CustomEvent("add-browser-panel", { detail: { url: browserUrl } }));
          }
        }
        // send lines to output — channel:"Run" (per-channel history)
        const lines = clean.split(/\r\n|\n/).map((l) => l.replace(/[ \t]+$/, "")).filter((l) => l.length > 0).slice(0, 200);
        for (const l of lines) out(l);
      } catch {}
    };
    const onExit = ({ runId, code, ms }) => {
      try {
        const id = String(runId);
        // Chained setup step (mise install) → resolve the waiter, skip the normal
        // history/diagnostics handling (this was setup, not a run).
        const pend = pendingExitRef.current;
        if (pend && String(id) === String(pend.runId)) {
          pendingExitRef.current = null;
          // Setup steps (auto-install / mise install) are chained, not user
          // runs — but they still need an exitCode, otherwise their tab stays
          // "running" forever and the titlebar Stop never clears.
          updateRun(id, { endedAt: Date.now(), exitCode: Number(code), ms: Number(ms) || 0 });
          writeTermForRun(id, `\x1b[90m[exit code ${code} in ${((Number(ms) || 0) / 1000).toFixed(1)}s]\x1b[0m\r\n`);
          try { pend.resolve(Number(code)); } catch {}
          return;
        }
        const info = runsRef.current[id];
        if (!info) {
          // Unknown run → still clean up pending exits if any
          return;
        }
        const label = info.label;
        const runFile = info.file || null;
        updateRun(id, { endedAt: Date.now(), exitCode: Number(code), ms: Number(ms) || 0 });
        const tail = `\x1b[90m[exit code ${code} in ${((Number(ms) || 0) / 1000).toFixed(1)}s]\x1b[0m\r\n`;
        writeTermForRun(id, tail);
        setHistory((prev) => [{ label, code: Number(code), ms: Number(ms) || 0, at: Date.now() }, ...prev].slice(0, HIST_MAX));
        // ── Problems panel sync ──────────────────────────────────────
        // Pass → clear that file's old runtime errors; fail → extract the
        // traceback/stack from the tail and show in Problems (click → editor).
        try {
          if (Number(code) === 0) {
            if (runFile) {
              window.dispatchEvent(new CustomEvent("codemirror:diagnostics", {
                detail: { path: runFile, markers: [], origin: "runtime" },
              }));
            }
          } else {
            const buf = window.__outputBuffer?.Run || [];
            const tailStr = buf.slice(-150).map((l) => l?.msg ?? "").join("\n");
            for (const d of parseRuntimeDiagnostics(tailStr, runFile)) {
              window.dispatchEvent(new CustomEvent("codemirror:diagnostics", { detail: d }));
            }
          }
        } catch {}
      } catch {}
    };
    let u1 = null, u2 = null;
    try { u1 = window.electronAPI?.onRunData?.(onData); } catch {}
    try { u2 = window.electronAPI?.onRunExit?.(onExit); } catch {}
    return () => { try { u1?.(); } catch {} try { u2?.(); } catch {} };
  }, [out]);

  // ── xterm console lifecycle (Terminal pattern) ───────────────────────
  useEffect(() => {
    let term = null, fit = null, ro = null, raf = 0, fitIv = null, disposed = false;
    let raf2 = 0;
    const el0 = termWrapRef.current;
    if (!el0) return undefined;

    const openPathLink = (text) => {
      try {
        const m = String(text || "").match(/^(.*?)(?::(\d+)(?::(\d+))?)?$/);
        if (!m) return;
        let p = m[1] || "";
        const line = parseInt(m[2] || "1", 10) || 1;
        const col = parseInt(m[3] || "1", 10) || 1;
        if (!p) return;
        // join relative paths to the ACTIVE run's cwd (for multi-run)
        const activeId = activeRunIdRef.current;
        const lastCwd = activeId ? runLastCwdRef.current[activeId] : null;
        if (!/^(?:[A-Za-z]:[\\/]|\\\\|\/)/.test(p) && lastCwd) {
          p = `${String(lastCwd).replace(/[\\/]+$/, "")}/${p}`;
        }
        window.dispatchEvent(new CustomEvent("open-file-in-editor", { detail: { path: p } }));
        setTimeout(() => {
          try { window.dispatchEvent(new CustomEvent("editor:revealLine", { detail: { path: p, line, column: col } })); } catch {}
        }, 300);
      } catch {}
    };

    try {
      term = new Terminal({
        cursorBlink: true,
        cursorStyle: "bar",
        fontFamily: "Consolas, 'Courier New', monospace",
        fontSize: 12,
        lineHeight: 1.2,
        letterSpacing: 0,
        scrollback: 1000,
        convertEol: true,
        theme: {
          background: cssVar("--bg-vscode"),
          foreground: cssVar("--text-bright"),
          cursor: cssVar("--teal"),
          cursorAccent: cssVar("--bg-vscode"),
          selectionBackground: cssVar("--term-selection"),
          black: cssVar("--border"),
          red: cssVar("--danger"),
          green: cssVar("--teal"),
          yellow: cssVar("--code-yellow"),
          blue: cssVar("--code-blue"),
          magenta: cssVar("--code-magenta"),
          cyan: cssVar("--code-cyan"),
          white: cssVar("--text-highlight"),
          brightBlack: cssVar("--term-bright-black"),
          brightRed: cssVar("--danger"),
          brightGreen: cssVar("--teal"),
          brightYellow: cssVar("--code-yellow"),
          brightBlue: cssVar("--code-blue"),
          brightMagenta: cssVar("--code-magenta"),
          brightCyan: cssVar("--code-cyan"),
          brightWhite: cssVar("--text-inverse"),
        },
      });
    } catch { return undefined; }
    fit = new FitAddon();
    try { term.loadAddon(fit); } catch {}
    // URLs clickable — localhost in Browser, rest in the OS browser (like Terminal)
    try {
      term.loadAddon(new WebLinksAddon((event, uri) => {
        try {
          if (/localhost|127\.0\.0\.1|^\d+\.\d+\.\d+\.\d+/.test(uri) || /^https?:\/\//i.test(uri)) {
            window.dispatchEvent(new CustomEvent("add-browser-panel", { detail: { url: uri, config: { type: "browser", title: "Browser", url: uri } } }));
          } else {
            window.electronAPI.openUrl(uri);
          }
        } catch {
          try { window.electronAPI.openUrl(uri); } catch {}
        }
      }));
    } catch {}
    // file[:line[:col]] links clickable — open in the editor
    try {
      term.registerLinkProvider({
        provideLinks(y, cb) {
          try {
            const line = term.buffer.active.getLine(y - 1)?.translateToString(true) || "";
            const out = [];
            const re = /([\w\-.\\/]+?\.(?:js|jsx|ts|tsx|mts|cts|mjs|cjs|py|pyw|go|php|java|rb|c|h|cpp|cc|cxx|hpp|cs|rs|swift|kt|dart|lua|pl|r|jl|sh|bat|cmd|ps1|json|html|htm|css|txt|log|md)(?::\d+(?::\d+)?)?)/g;
            let m;
            let guard = 0;
            while ((m = re.exec(line)) && guard++ < 20) {
              const text = m[1];
              const start = m.index;
              if (/^https?:\/\//i.test(text)) continue; // handled by WebLinksAddon
              out.push({
                range: { start: { x: start + 1, y }, end: { x: start + text.length + 1, y } },
                text,
                activate: (_e, t) => openPathLink(t || text),
              });
            }
            cb(out);
          } catch { try { cb(undefined); } catch {} }
        },
      });
    } catch {}

    const el = termWrapRef.current;
    if (!el) { try { term.dispose(); } catch {} return undefined; }
    try { el.innerHTML = ""; } catch {}
    try { term.open(el); } catch { try { term.dispose(); } catch {} return undefined; }
    termRef.current = term;
    fitRef.current = fit;
    try {
      term.writeln("\x1b[90mRun console — output here, full log in Output › Run. Type to send input to a running process.\x1b[0m");
    } catch {}

    // Typing → send stdin to the ACTIVE run (ignore when idle)
    try {
      term.onData((data) => {
        try {
          const activeId = activeRunIdRef.current;
          if (!activeId) return;
          const runInfo = runsRef.current?.[activeId];
          if (!runInfo) return;
          // ignore once exited/ended (the user should know)
          if (typeof runInfo.exitCode === "number") return;
          window.electronAPI?.runWrite?.(activeId, data)?.catch?.(() => {});
        } catch {}
      });
    } catch {}

    const safeFit = () => {
      try {
        if (disposed || !fit || !term || !termWrapRef.current) return;
        if (termWrapRef.current.offsetWidth === 0 || termWrapRef.current.offsetHeight === 0) return;
        fit.fit();
      } catch {}
    };
    // First fit fails when mounted in a hidden tab — fit once visible
    fitIv = setInterval(safeFit, 800);
    const stopFit = () => { try { clearInterval(fitIv); } catch {} fitIv = null; };
    // Stop the interval 3s after the first successful fit (resize is handled by RO)
    raf = requestAnimationFrame(function tick() {
      if (disposed) return;
      try {
        if (termWrapRef.current && termWrapRef.current.offsetWidth > 0) {
          safeFit();
          raf2 = requestAnimationFrame(() => { if (!disposed) setTimeout(stopFit, 3000); });
          return;
        }
      } catch {}
      raf = requestAnimationFrame(tick);
    });
    try {
      ro = new ResizeObserver(() => safeFit());
      ro.observe(el);
    } catch {}
    return () => {
      disposed = true;
      try { cancelAnimationFrame(raf); } catch {}
      try { cancelAnimationFrame(raf2); } catch {}
      try { clearInterval(fitIv); } catch {}
      try { ro?.disconnect(); } catch {}
      try { term?.dispose(); } catch {}
      if (termRef.current === term) termRef.current = null;
      fitRef.current = null;
    };
  }, []);

  // ── Config list ─────────────────────────────────────────────────────────
  // currentRunner is rebuilt fresh on every render so probes updates pick
  // up the right binary / missing-hint (incl. py -> python fallback).
  const currentRunner = (() => {
    if (!activeFile) return null;
    const built = buildRunnerForFile(activeFile, probes);
    if (!built) return null;
    if (built.live) return { live: true, file: built.file, ok: true, cmd: "live-server", hint: `Live Server ${baseName(activeFile)}` };
    return { cmd: resolveCmd(built.cmd, probes), ok: !!built.ok, hint: built.hint, missing: built.missing, file: activeFile };
  })();

  // Badge color helper (category → CSS color var)
  const badgeColor = (cat) => {
    switch (cat) {
      case "npm": return "var(--code-magenta)";
      case "make": return "var(--code-yellow)";
      case "docker": return "var(--code-blue)";
      case "task": case "just": return "var(--text-highlight)";
      case "dotnet": return "var(--code-cyan)";
      case "cargo": return "var(--code-orange, var(--git-modified))";
      case "go": return "var(--code-cyan)";
      case "python": return "var(--code-yellow)";
      case "ruby": return "var(--danger)";
      case "php": return "var(--code-magenta)";
      case "dart": return "var(--code-cyan)";
      case "java": return "var(--code-orange, var(--git-modified))";
      case "tools": return "var(--teal)";
      case "static": return "var(--code-green, var(--teal))";
      default: return "var(--text-muted)";
    }
  };

  const configs = [
    // ALL auto-detected configs (in an array, priority sorted — detectAutoConfig returns sorted)
    ...autos.map((a) => ({
      id: a.id,
      name: a.name,
      hint: a.badge ? `[${a.badge}] ${a.shortName || a.name}` : (a.shortName || a.name),
      badge: a.badge,
      badgeCategory: a.category,
      auto: true,
      autoCfg: a,
      run: a.kind === "live" ? { live: true, file: a.file, cwd: a.cwd } : { cmd: a.cmd, args: a.args, cwd: a.cwd },
    })),
    {
      id: "__current__",
      name: activeFile ? `Current File — ${baseName(activeFile)}` : "Current File — (none open)",
      disabled: !currentRunner || (probes ? !currentRunner.ok && !currentRunner.live : false),
      hint: !activeFile
        ? "Open a file"
        : !currentRunner
          ? `no runner for ${extOf(activeFile) || "this type"}`
          : (currentRunner.live ? currentRunner.hint
            : (probes && !currentRunner.ok ? `${currentRunner.missing || currentRunner.cmd} not found — install it or pick another config` : currentRunner.hint)),
      badge: activeFile ? extOf(activeFile).slice(1).toUpperCase() : null,
      badgeCategory: "tools",
      run: currentRunner,
      file: activeFile,
    },
    ...npmScripts.map((s) => ({
      id: `npm:${s}`,
      name: `npm run ${s}`,
      hint: `package.json script`,
      badge: "npm",
      badgeCategory: "npm",
      run: { cmd: RUNTIME_CMD.npm, args: ["run", s], cwd: projectRoot },
    })),
    ...customs.map((c) => ({
      id: `custom:${c.id}`,
      name: c.name,
      hint: [c.cmd, ...(c.args || [])].join(" ").slice(0, 80),
      badge: "Custom",
      badgeCategory: "tools",
      run: { cmd: c.cmd, args: c.args || [], cwd: c.cwd || projectRoot },
      customId: c.id,
    })),
  ];
  const active = configs.find((c) => c.id === selected) || configs[0];

  // ── Top ▾ dropdown bridge ─────────────────────────────────────────────
  // configs are fresh every render — keep in a ref for poll/dropdown.
  const configsRef = useRef([]);
  configsRef.current = configs;
  // Broadcast only when options change (no storm on every render).
  const optionsKey = `${selected}~${configs.map((c) => `${c.id}|${c.disabled ? 1 : 0}|${c.name}`).join("~")}`;
  const lastOptionsKeyRef = useRef("");
  useEffect(() => {
    if (lastOptionsKeyRef.current === optionsKey) return;
    lastOptionsKeyRef.current = optionsKey;
    try {
      window.dispatchEvent(new CustomEvent("run:options", {
        detail: {
          options: configsRef.current.map((c) => ({ id: c.id, name: c.name, hint: c.hint, disabled: !!c.disabled })),
          selected,
        },
      }));
    } catch {}
  });

  // Static projects: open Live Server (in a browser tab)
  const runLive = useCallback(async (a) => {
    setErr(null);
    const label = a?.name || "Live Server";
    try {
      const res = await window.electronAPI?.startLiveServer?.(a.cwd || projectRoot, a.file);
      if (res?.url) {
        out(`Live Server → ${res.url}`);
        try { window.dispatchEvent(new CustomEvent("add-browser-panel", { detail: { url: res.url } })); } catch {}
        setHistory((prev) => [{ label, code: 0, ms: 0, at: Date.now() }, ...prev].slice(0, HIST_MAX));
      } else {
        setErr("Live Server start failed");
        out("Live Server start failed", "error");
      }
    } catch (e) {
      setErr(e?.message || String(e));
      out(`Live Server failed: ${e?.message || e}`, "error");
    }
  }, [projectRoot, out]);

  // Helper: given a config id/auto entry, also fall back to the current file in doRun
  const resolveCfgToRun = useCallback(async (cfg) => {
    // Never launch a stale config from the previous project (switch in flight).
    if (!syncProjectRoot()) return { err: "Project changed — detecting run commands, press Run again" };
    // State can lag behind a just-opened/switched tab (the titlebar Run button
    // fires in the same tick) — refresh from the live layout first.
    try {
      const liveFile = findActiveEditorFile();
      if (liveFile && liveFile !== activeFileRef.current) {
        activeFileRef.current = liveFile;
        setActiveFile(liveFile);
      }
    } catch {}
    let c = cfg || active;
    if (!c) return { err: "Nothing selected" };
    if (c.disabled) {
      if (c.id === "__current__" && activeFile) {
        const b = buildRunnerForFile(activeFile, probesRef.current);
        if (b && !b.ok) {
          const handled = await tryMiseForFile(activeFile, b.missing);
          if (handled) return { handled: true };
          return { err: `${b.missing || "runtime"} not found — install it and press ↻, or pick another config` };
        }
      }
      return { err: c.hint || "option disabled" };
    }
    // AUTO entry — run array entries directly.
    // "__auto__" is the old sentinel if seen anywhere → first auto or current file.
    if (c.id === "__auto__") {
      const list = autosRef.current;
      const first = list?.[0];
      if (first && first.kind === "live") {
        runLive(first);
        return { handled: true };
      }
      if (first) {
        c = { id: first.id, name: first.name, run: first.kind === "live" ? { live: true, file: first.file, cwd: first.cwd } : { cmd: first.cmd, args: first.args, cwd: first.cwd } };
      } else {
        // fallback: current file try
        const f = activeFileRef.current;
        const fb = buildRunnerForFile(f, probesRef.current);
        if (f && fb) {
          if (fb.live) { runLive({ name: `Live Server — ${baseName(f)}`, file: fb.file, cwd: projectRootRef.current }); return { handled: true }; }
          if (fb.ok) { c = { id: "__current__", name: `Current File — ${baseName(f)}`, run: { cmd: resolveCmd(fb.cmd, probesRef.current), args: fb.args }, file: f }; }
          else {
            const handled = await tryMiseForFile(f, fb.missing);
            if (handled) return { handled: true };
            return { err: `${fb.missing || "runtime"} missing` };
          }
        } else {
          return { err: "Nothing to run — open a code file or a project" };
        }
      }
    }
    // Current-file config: rebuild the runner
    if (c.id === "__current__") {
      const f = c.file || activeFileRef.current;
      const fb = buildRunnerForFile(f, probesRef.current);
      if (!fb) return { err: `No runner for ${extOf(f) || "this type"} yet` };
      if (fb.live) { runLive({ name: `Live Server — ${baseName(f)}`, file: fb.file, cwd: projectRootRef.current }); return { handled: true }; }
      if (!fb.ok) {
        const handled = await tryMiseForFile(f, fb.missing);
        if (handled) return { handled: true };
        return { err: `${fb.missing || "runtime"} not found — install it and press ↻` };
      }
      c = { ...c, run: { cmd: resolveCmd(fb.cmd, probesRef.current), args: fb.args } };
    }
    if (!c.run) return { err: "no run spec" };
    const raw = { ...c.run, cmd: resolveCmd(c.run.cmd, probesRef.current) };
    const sp = splitCmdLine(raw.cmd, raw.args);
    const run = { ...raw, cmd: resolveCmd(sp.cmd, probesRef.current), args: sp.args };
    const cwd = run.cwd || (c.id === "__current__" && (c.file || activeFileRef.current) ? (dirName(c.file || activeFileRef.current) || projectRootRef.current) : projectRootRef.current) || undefined;
    const args = run.args || [];
    const label = c.name;
    const runFile = (c.id === "__current__" ? (c.file || activeFileRef.current) : null) || null;
    return { run: run, cwd, args, label, runFile, live: run.live ? run : null, cfg: c };
  }, [active, autosRef, tryMiseForFile, runLive, syncProjectRoot]);

  const doRun = useCallback(async (cfg) => {
    const r = await resolveCfgToRun(cfg);
    if (r?.handled) return;
    if (r?.err) { setErr(r.err); out(r.err, "warn"); return; }
    if (!r?.run) return;
    const { run, cwd, args, label, runFile } = r;
    // Live: runLive already handled it
    if (run.live) {
      const liveCfg = r.cfg?.autoCfg || (r.cfg?.run?.live ? r.cfg?.run : null);
      if (liveCfg) { await runLive({ name: label, file: liveCfg.file || liveCfg.cwd, cwd: liveCfg.cwd || cwd }); return; }
    }
    // ── Deps auto-install (npm/pip/go mod) — chained PTY step ──
    let autoInstall = null;
    try {
      const rootForInstall = run.cwd || r.cfg?.cwd || projectRootRef.current;
      autoInstall = await getInstallCommand(rootForInstall, probesRef.current);
    } catch {}
    if (autoInstall) {
      const banner = `\x1b[33m[auto-install] ${autoInstall.label}...\x1b[0m\r\n`;
      const tmpId = `run-install-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
      writeTermForRun(tmpId, banner);
      out(`Auto-install: ${autoInstall.label}`);
      const insId = tmpId;
      addRun({ runId: insId, label: autoInstall.label, startedAt: Date.now(), cwd: autoInstall.cwd || null, file: runFile });
      let ires = null;
      try {
        ires = await window.electronAPI?.runStart?.({
          runId: insId,
          cmd: resolveCmd(autoInstall.cmd, probesRef.current),
          args: autoInstall.args || [],
          cwd: autoInstall.cwd,
          label: autoInstall.label,
        });
      } catch (e) { ires = { ok: false, error: e?.message || String(e) }; }
      if (!ires?.ok) {
        removeRun(insId);
        const msg = `Auto-install could not start: ${ires?.error || "unknown"}`;
        setErr(msg);
        out(msg, "error");
        return;
      }
      const rootBeforeInstall = projectRootRef.current || null;
      const icode = await waitRunExit(insId);
      if ((projectRootRef.current || null) !== rootBeforeInstall) return; // switched — don't continue in the old one
      if (Number(icode) !== 0) {
        const msg = `${autoInstall.label} failed (exit ${icode}) — fix errors above, then Run again`;
        setErr(msg);
        out(msg, "error");
        try { setHistory((prev) => [{ label: autoInstall.label, code: Number(icode), ms: 0, at: Date.now() }, ...prev].slice(0, HIST_MAX)); } catch {}
        return;
      }
    }
    return spawnRun({ cmd: run.cmd, args, cwd, label, file: runFile });
  }, [resolveCfgToRun, runLive, spawnRun, waitRunExit, out]);

  // Stop a SPECIFIC run or the active run
  const stopRun = useCallback(async (runId) => {
    try {
      const id = runId || activeRunIdRef.current;
      if (!id) return;
      await window.electronAPI?.runStop?.(id);
    } catch {}
  }, []);
  const doStop = useCallback(async () => {
    // The selected tab may be an already-finished setup/run — stop a run that
    // is actually alive, newest first.
    let id = activeRunIdRef.current;
    const activeInfo = id ? runsRef.current?.[id] : null;
    if (id && activeInfo && typeof activeInfo.exitCode === "number") id = null;
    if (!id) {
      const alive = Object.entries(runsRef.current || {})
        .filter(([, r]) => r && typeof r.exitCode !== "number")
        .sort((a, b) => (b[1].startedAt || 0) - (a[1].startedAt || 0));
      id = alive[0]?.[0] || null;
    }
    if (id) { await stopRun(id); return; }
    // The panel may have been hidden and remounted (its runs map is empty),
    // while the PTY is still alive in main. Stop the newest one.
    try {
      const list = await window.electronAPI?.runList?.();
      const newest = [...(list || [])].sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0))[0];
      if (newest?.runId) await stopRun(newest.runId);
    } catch {}
  }, [stopRun]);

  // Restart a specific run (stop first, wait briefly, then relaunch from the matching config — best-effort)
  const restartRun = useCallback(async (runId) => {
    try {
      const id = runId || activeRunIdRef.current;
      if (!id) { doRun(); return; }
      const info = runsRef.current?.[id];
      if (!info) return;
      try { await window.electronAPI?.runStop?.(id); } catch {}
      // Find the matching config by label; launch from it if found
      if (info.label) {
        setTimeout(() => {
          try {
            const list = configsRef.current || [];
            const same = list.find((c) => c.name === info.label);
            if (same) doRun(same);
          } catch {}
        }, 200);
      }
    } catch {}
  }, [doRun, stopRun]);

  // Stop ALL (helper for the header's right side — exposed via window)
  const stopAllRuns = useCallback(async () => {
    try {
      const all = Object.keys(runsRef.current || {});
      for (const id of all) {
        const info = runsRef.current[id];
        if (info && typeof info.exitCode !== "number") {
          try { await window.electronAPI?.runStop?.(id); } catch {}
        }
      }
    } catch {}
  }, []);

  // ── Status-bar button bridge ────────────────────────────────────────────
  // window.__pendingAutoRun = { auto:true } → first auto option or current file.
  // "run:stopCurrent" event → stop the active run.
  // Broadcast "run:status" on every runs/activeRunId change (the status button listens).
  const doRunRef = useRef(null);
  doRunRef.current = doRun;
  useEffect(() => {
    const onRunRequest = () => {
      // Wrong project bound (switch in progress) → re-detect and stay pending.
      if (!syncProjectRoot()) return;
      // Project config detection still running → keep the request pending; the
      // 700ms poll fires it once the auto commands (npm run dev / …) are known.
      if (!configsReadyRef.current) return;
      window.__pendingAutoRun = null;
      // If auto entries exist → first auto (Vite/Next etc.), else current-file fallback
      const first = autosRef.current?.[0];
      if (first) {
        try { doRunRef.current?.({ id: first.id, name: first.name, auto: true, autoCfg: first, run: first.kind === "live" ? { live: true, file: first.file, cwd: first.cwd } : { cmd: first.cmd, args: first.args, cwd: first.cwd } }); } catch {}
      } else {
        try { doRunRef.current?.({ id: "__auto__", auto: true }); } catch {}
      }
    };
    const iv = setInterval(() => {
      try {
        if (!syncProjectRoot()) return;
        if (!configsReadyRef.current) return;
        if (window.__pendingAutoRun) {
          window.__pendingAutoRun = null;
          try {
            const first = autosRef.current?.[0];
            if (first) doRunRef.current?.({ id: first.id, name: first.name, auto: true, autoCfg: first, run: first.kind === "live" ? { live: true, file: first.file, cwd: first.cwd } : { cmd: first.cmd, args: first.args, cwd: first.cwd } });
            else doRunRef.current?.({ id: "__auto__", auto: true });
          } catch {}
        }
        if (window.__pendingRunOption) {
          const { id } = window.__pendingRunOption || {};
          window.__pendingRunOption = null;
          try {
            const list = configsRef.current || [];
            const cfg = list.find((x) => x.id === id);
            if (cfg) doRunRef.current?.(cfg);
            else {
              setErr("That run option no longer exists — pick again from the panel");
              out(`Run option not found: ${id}`, "warn");
            }
          } catch {}
        }
      } catch {}
    }, 700);
    const onStopReq = () => { try { doStop(); } catch {} };
    window.addEventListener("run:request", onRunRequest);
    window.addEventListener("run:stopCurrent", onStopReq);
    return () => {
      // Must clear the poll: an unmounted panel would otherwise keep consuming
      // __pendingAutoRun and start runs whose exit listener is already gone.
      clearInterval(iv);
      window.removeEventListener("run:request", onRunRequest);
      window.removeEventListener("run:stopCurrent", onStopReq);
    };
  }, [out, doStop, autosRef, syncProjectRoot]);
  // Status broadcast: multiple-run count + active label
  useEffect(() => {
    try {
      const runningIds = Object.values(runs || {}).filter((r) => typeof r.exitCode !== "number");
      const activeInfo = activeRunId ? runs[activeRunId] : null;
      window.dispatchEvent(new CustomEvent("run:status", {
        detail: runningIds.length
          ? { running: true, count: runningIds.length, label: activeInfo?.label || `${runningIds.length} running` }
          : { running: false },
      }));
    } catch {}
  }, [runs, activeRunId]);

  const deleteCustom = useCallback((id) => {
    setCustoms((prev) => prev.filter((c) => c.id !== id));
    setSelected((s) => (s === `custom:${id}` ? (autos?.[0]?.id || "__current__") : s));
  }, [autos]);

  const addCustom = useCallback(() => {
    const name = form.name.trim();
    const cmd = form.cmd.trim();
    if (!name || !cmd) return;
    const args = form.args.split(/\s+/).map((a) => a.trim()).filter(Boolean);
    const id = `c${Date.now().toString(36)}`;
    setCustoms((prev) => [...prev, { id, name, cmd, args, cwd: form.cwd.trim() || null }]);
    setSelected(`custom:${id}`);
    setForm({ name: "", cmd: "", args: "", cwd: "" });
    setShowAdd(false);
  }, [form]);

  const runningArr = Object.entries(runs || {});
  const runningCount = runningArr.filter(([, r]) => typeof r.exitCode !== "number").length;
  const activeRunInfo = activeRunId ? runs[activeRunId] : null;
  const dot = runningCount > 0 ? "var(--teal)" : "var(--text-muted)";
  const runtimeHint = probes
    ? ["node", "python", "php", "go", "java", "gcc", "gpp", "cargo", "rustc", "ruby", "dotnet", "dart", "tsx", "deno", "bun", "lua", "perl", "rscript", "julia"]
      .filter((k) => probes[k]).map((k) => `${k} ${String(probes[k]).split(" ")[0]}`).join(" • ") || "no runtimes found — install node/python/java/gcc and press ↻"
    : "detecting runtimes…";

  const btn = {
    background: "var(--bg-surface)", border: "1px solid var(--border-light)", color: "var(--text-bright)",
    padding: "var(--space-4) var(--space-10)", borderRadius: "var(--radius-sm)", cursor: "pointer",
    fontSize: "var(--fs-body)", fontWeight: "var(--fw-semibold)", display: "inline-flex",
    alignItems: "center", gap: "var(--space-6)",
  };
  const btnPrimary = { ...btn, background: "var(--grad-teal)", color: "var(--ink-on-teal)", border: "none" };
  const inp = {
    background: "var(--bg-surface)", color: "var(--text-bright)", border: "1px solid var(--border-light)",
    borderRadius: "var(--radius-sm)", fontSize: "var(--fs-body)", padding: "var(--space-4) var(--space-8)", width: "100%",
    boxSizing: "border-box", outline: "none",
  };

  return (
    <div style={{ display: "flex", flexDirection: "column", height: "100%", background: "var(--bg-surface)", color: "var(--text-bright)", fontFamily: "sans-serif", overflow: "hidden" }}>
      {/* xterm measuring guards (keep the monospace grid correct even without the Terminal panel) */}
      <style>{`.run-console .xterm, .run-console .xterm * { font-kerning: none; }
.run-console .xterm-rows span, .run-console .xterm-char-measure-element { font-family: inherit; }
.run-console .xterm { height: 100%; padding: 0 !important; background: var(--bg-vscode) !important; }
.run-console .xterm-viewport { scrollbar-width: thin; background: var(--bg-vscode) !important; }
.run-console .xterm-screen { background: var(--bg-vscode) !important; }
.run-console .xterm-rows { font-variant-ligatures: none; letter-spacing: normal; }
.run-tab-row::-webkit-scrollbar { height: 4px; }
.run-badge { display:inline-block; font-size:10px; font-weight:700; padding:1px 6px; border-radius:999px; letter-spacing:.3px; margin-left:6px; line-height:1.4; }`}</style>
      {/* Header */}
      <div style={{ display: "flex", alignItems: "center", gap: "var(--space-8)", padding: "var(--space-6) var(--space-12)", background: "var(--bg-vscode)", borderBottom: "var(--space-1) solid var(--bg-active)", flexShrink: 0 }}>
        <span style={{ width: 8, height: 8, borderRadius: "var(--radius-round)", background: dot, boxShadow: runningCount > 0 ? "0 0 6px var(--teal)" : "none", animation: runningCount > 0 ? "pulse 1.4s infinite" : "none" }} />
        <span style={{ fontSize: "var(--fs-body)", fontWeight: "var(--fw-semibold)" }}>Run &amp; Debug</span>
        {runningCount > 0 && (
          <span style={{ fontSize: "var(--fs-tiny)", background: "var(--teal-a22)", color: "var(--teal)", padding: "var(--space-1) var(--space-6)", borderRadius: "var(--radius-sm)" }}>
            {runningCount} running
          </span>
        )}
        {activeRunInfo && (
          <span style={{ fontSize: "var(--fs-tiny)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", maxWidth: 260, color: "var(--text-muted)" }} title={activeRunInfo.label}>
            {activeRunInfo.label}
            {typeof activeRunInfo.exitCode === "number" ? ` · exit ${activeRunInfo.exitCode}` : ""}
          </span>
        )}
        <div style={{ marginLeft: "auto", display: "flex", gap: "var(--space-4)" }}>
          {!activeRunInfo || typeof activeRunInfo.exitCode === "number" ? (
            <button onClick={() => doRun()} disabled={!active || active.disabled} title={active?.disabled ? active.hint : `Run ${active?.name}`} style={{ ...btnPrimary, opacity: !active || active.disabled ? 0.45 : 1, cursor: !active || active.disabled ? "default" : "pointer" }}>
              <span>▶</span> Run
            </button>
          ) : (
            <button onClick={() => stopRun(activeRunId)} title={`Stop ${activeRunInfo.label || ""}`} style={{ ...btn, borderColor: "var(--error-border-short)", color: "var(--error-text)" }}>
              <span>■</span> Stop
            </button>
          )}
          <button onClick={() => restartRun(activeRunId)} disabled={!active || active.disabled} title={activeRunInfo ? "Restart active" : "Restart"} style={{ ...btn, opacity: !active || active.disabled ? 0.45 : 1 }}>
            <span>↻</span>
          </button>
          {runningCount > 1 && (
            <button onClick={stopAllRuns} title={`Stop all ${runningCount} runs`} style={{ ...btn, borderColor: "var(--error-border-short)", color: "var(--error-text)" }}>
              <span>■■</span>
            </button>
          )}
        </div>
      </div>

      {/* Run Tabs — multi run UI */}
      {runningArr.length > 0 && (
        <div className="run-tab-row" style={{ display: "flex", gap: 4, padding: "4px var(--space-12)", background: "var(--bg-vscode)", borderBottom: "1px solid var(--bg-active)", overflowX: "auto", flexShrink: 0, scrollbarWidth: "thin" }}>
          {runningArr.map(([id, info]) => {
            const isActive = id === activeRunId;
            const isRunning = typeof info.exitCode !== "number";
            return (
              <div
                key={id}
                onClick={() => switchRunTab(id)}
                title={info.label}
                style={{
                  display: "flex", alignItems: "center", gap: 6, flexShrink: 0,
                  padding: "4px 10px", borderRadius: "var(--radius-sm)",
                  cursor: "pointer", fontSize: "var(--fs-tiny)",
                  background: isActive ? "var(--bg-active)" : "transparent",
                  border: `1px solid ${isActive ? "var(--border-light)" : "transparent"}`,
                  color: isRunning ? "var(--text-bright)" : "var(--text-muted)",
                  maxWidth: 240,
                }}
              >
                <span style={{
                  width: 6, height: 6, borderRadius: "var(--radius-round)", flexShrink: 0,
                  background: isRunning ? "var(--teal)" : (info.exitCode === 0 ? "var(--teal)" : "var(--danger)"),
                  boxShadow: isRunning ? "0 0 4px var(--teal)" : "none",
                  animation: isRunning ? "pulse 1.4s infinite" : "none",
                }} />
                <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{info.label}</span>
                <button
                  onClick={(ev) => { ev.stopPropagation(); stopRun(id); }}
                  title={`Stop ${info.label || ""}`}
                  style={{
                    background: "transparent", border: "none", color: isRunning ? "var(--error-text)" : "var(--text-muted)",
                    cursor: "pointer", padding: 0, fontSize: 12, lineHeight: 1, opacity: isActive ? 1 : 0,
                  }}
                  onMouseEnter={(ev) => { ev.currentTarget.style.opacity = 1; }}
                  onMouseLeave={(ev) => { ev.currentTarget.style.opacity = isActive ? 1 : 0; }}
                >×</button>
              </div>
            );
          })}
        </div>
      )}

      <div style={{ flex: 1, overflowY: "auto", padding: "var(--space-8) var(--space-12)", display: "flex", flexDirection: "column", gap: "var(--space-10)" }}>
        {err && (
          <div style={{ padding: "var(--space-6) var(--space-8)", background: "var(--error-bg)", border: "1px solid var(--error-border-short)", borderRadius: "var(--radius-sm)", color: "var(--error-text)", fontSize: "var(--fs-small)" }}>
            {err}
          </div>
        )}

        {/* Launch */}
        <div>
          <div style={{ fontSize: "var(--fs-tiny)", fontWeight: "var(--fw-bold)", letterSpacing: 0.5, textTransform: "uppercase", color: "var(--text-muted)", marginBottom: "var(--space-4)" }}>Launch</div>
          <select
            value={active?.id || "__current__"}
            onChange={(e) => setSelected(e.target.value)}
            style={{ ...inp, cursor: "pointer", fontFamily: "var(--font-ui, sans-serif)" }}
          >
            {configs.map((c) => (
              <option key={c.id} value={c.id} disabled={!!c.disabled}>
                {c.name}{c.disabled ? ` — ${c.hint}` : ""}
              </option>
            ))}
          </select>
          {/* Badges row — show the selected item's badges so the category is visible */}
          <div style={{ marginTop: "var(--space-4)", display: "flex", alignItems: "center", gap: "var(--space-6)", flexWrap: "wrap" }}>
            {active?.badge && (
              <span
                className="run-badge"
                style={{
                  background: `${badgeColor(active.badgeCategory || "tools")}22`,
                  color: badgeColor(active.badgeCategory || "tools"),
                  border: `1px solid ${badgeColor(active.badgeCategory || "tools")}44`,
                }}
              >
                {active.badge}
              </span>
            )}
            <span style={{ fontSize: "var(--fs-tiny)", color: "var(--text-muted)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", flex: 1, minWidth: 0 }} title={active?.hint || runtimeHint}>
              {active?.hint || runtimeHint}
            </span>
            <button onClick={refreshProbes} title="Re-detect runtimes" style={{ background: "transparent", border: "none", color: "var(--icon)", cursor: "pointer", fontSize: "var(--fs-small)", padding: 0, flexShrink: 0 }}>↻</button>
          </div>
          {autos?.length > 0 && (
            <div style={{ fontSize: "var(--fs-tiny)", color: "var(--text-muted)", marginTop: "var(--space-4)" }}>
              {autos.length} commands auto-detected from project files.
            </div>
          )}
          {!projectRoot && (
            <div style={{ fontSize: "var(--fs-small)", color: "var(--text-muted)", marginTop: "var(--space-4)" }}>No project open — runs use the file's folder. npm scripts need a project.</div>
          )}
        </div>

        {/* Console — real terminal (colors, links, input). Full log → Output › Run */}
        <div style={{ display: "flex", flexDirection: "column", flex: 1, minHeight: 170 }}>
          <div style={{ fontSize: "var(--fs-tiny)", fontWeight: "var(--fw-bold)", letterSpacing: 0.5, textTransform: "uppercase", color: "var(--text-muted)", marginBottom: "var(--space-4)", display: "flex", alignItems: "center", gap: "var(--space-6)" }}>
            <span>Console</span>
            <span style={{ fontWeight: "var(--fw-medium)", textTransform: "none", letterSpacing: 0 }}>
              {activeRunInfo && typeof activeRunInfo.exitCode !== "number"
                ? "type to send input • links are clickable"
                : "full log → Output › Run"}
            </span>
            {activeRunInfo && typeof activeRunInfo.exitCode === "number" && (
              <span style={{
                marginLeft: "auto", fontWeight: "var(--fw-medium)", textTransform: "none",
                color: activeRunInfo.exitCode === 0 ? "var(--teal)" : "var(--error-text)",
              }}>
                {activeRunInfo.exitCode === 0 ? "✓ succeeded" : `✕ exit ${activeRunInfo.exitCode}`}
                {activeRunInfo.ms ? ` · ${(Number(activeRunInfo.ms) / 1000).toFixed(1)}s` : ""}
              </span>
            )}
          </div>
          <div
            ref={termWrapRef}
            className="run-console"
            style={{ flex: 1, minHeight: 140, overflow: "hidden", background: "var(--bg-vscode)", border: "1px solid var(--bg-active)", borderRadius: "var(--radius-sm)", padding: "var(--space-4) var(--space-6)", boxSizing: "border-box" }}
          />
        </div>

        {/* Custom configs */}
        <div>
          <div style={{ display: "flex", alignItems: "center", marginBottom: "var(--space-4)" }}>
            <span style={{ fontSize: "var(--fs-tiny)", fontWeight: "var(--fw-bold)", letterSpacing: 0.5, textTransform: "uppercase", color: "var(--text-muted)" }}>My commands</span>
            <button onClick={() => setShowAdd((v) => !v)} title="New custom command" style={{ ...btn, marginLeft: "auto", padding: "var(--space-1) var(--space-8)" }}>+ New</button>
          </div>
          {showAdd && (
            <div style={{ display: "flex", flexDirection: "column", gap: "var(--space-6)", marginBottom: "var(--space-6)", background: "var(--bg-vscode)", border: "1px solid var(--bg-active)", borderRadius: "var(--radius-sm)", padding: "var(--space-8)" }}>
              <input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} placeholder="Name — e.g. Dev server" style={inp} />
              <input value={form.cmd} onChange={(e) => setForm({ ...form, cmd: e.target.value })} placeholder="Command — e.g. node, python, npm" style={{ ...inp, fontFamily: "var(--font-code)" }} />
              <input value={form.args} onChange={(e) => setForm({ ...form, args: e.target.value })} placeholder="Args — e.g. server.js --port 3000" style={{ ...inp, fontFamily: "var(--font-code)" }} />
              <input value={form.cwd} onChange={(e) => setForm({ ...form, cwd: e.target.value })} placeholder="Folder (optional — default project root)" style={inp} />
              <div style={{ display: "flex", gap: "var(--space-6)", justifyContent: "flex-end" }}>
                <button onClick={() => setShowAdd(false)} style={btn}>Cancel</button>
                <button onClick={addCustom} disabled={!form.name.trim() || !form.cmd.trim()} style={{ ...btnPrimary, opacity: !form.name.trim() || !form.cmd.trim() ? 0.45 : 1 }}>Add</button>
              </div>
            </div>
          )}
          {customs.length === 0 && !showAdd && (
            <div style={{ fontSize: "var(--fs-small)", color: "var(--text-placeholder)" }}>No custom commands yet.</div>
          )}
          {customs.map((c) => (
            <div key={c.id} style={{ display: "flex", alignItems: "center", gap: "var(--space-8)", padding: "var(--space-4) 0", borderBottom: "1px solid var(--bg-active)" }}>
              <div style={{ flex: 1, minWidth: 0 }}>
                <div style={{ fontSize: "var(--fs-body)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{c.name}</div>
                <div style={{ fontSize: "var(--fs-tiny)", color: "var(--text-muted)", fontFamily: "var(--font-code)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                  {[c.cmd, ...(c.args || [])].join(" ")}
                </div>
              </div>
              <button onClick={() => doRun({ id: `custom:${c.id}`, name: c.name, run: { cmd: c.cmd, args: c.args || [], cwd: c.cwd || projectRoot } })} title={`Run ${c.name}`} style={btn}>▶</button>
              <button onClick={() => deleteCustom(c.id)} title="Delete" style={{ ...btn, color: "var(--error-text)" }}>×</button>
            </div>
          ))}
        </div>

        {/* History */}
        {history.length > 0 && (
          <div>
            <div style={{ display: "flex", alignItems: "center", marginBottom: "var(--space-4)" }}>
              <span style={{ fontSize: "var(--fs-tiny)", fontWeight: "var(--fw-bold)", letterSpacing: 0.5, textTransform: "uppercase", color: "var(--text-muted)" }}>Recent</span>
              <button onClick={() => setHistory([])} title="Clear history" style={{ ...btn, marginLeft: "auto", padding: "var(--space-1) var(--space-8)" }}>Clear</button>
            </div>
            {history.map((h, i) => (
              <div key={`${h.at}-${i}`} style={{ display: "flex", alignItems: "center", gap: "var(--space-8)", padding: "var(--space-4) 0", borderBottom: "1px solid var(--bg-active)", fontSize: "var(--fs-small)" }}>
                <span style={{ color: h.code === 0 ? "var(--teal)" : h.code === -1 ? "var(--error-text)" : "var(--git-modified)", fontWeight: "var(--fw-bold)", flexShrink: 0 }}>
                  {h.code === 0 ? "✓" : "✕"} {h.code}
                </span>
                <span style={{ flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }} title={h.label}>{h.label}</span>
                <span style={{ color: "var(--text-muted)", flexShrink: 0 }}>{(Number(h.ms) / 1000).toFixed(1)}s</span>
              </div>
            ))}
          </div>
        )}

        <div style={{ fontSize: "var(--fs-tiny)", color: "var(--text-placeholder)", marginTop: "auto", paddingTop: "var(--space-8)" }}>
          Debug adapters (breakpoints, variables, watch) — coming in phase 2.
        </div>
      </div>
    </div>
  );
};

export default RunPanel;

