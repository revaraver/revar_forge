import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { settings as ompSettings } from "@oh-my-pi/pi-coding-agent";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

interface SettingOption {
  value: string;
  label: string;
}

interface SettingDef {
  id: string;
  type: string;
  tab: string;
  group: string;
  label: string;
  description: string;
  defaultVal: string | null;
  values: string[];
  options: SettingOption[];
}

interface ZhDict {
  version: number;
  tabs: Record<string, string>;
  groups: Record<string, string>;
  items: Record<string, { label: string; description: string }>;
  fallbackCatalog?: SettingDef[];
}

interface CatalogCache {
  exePath: string;
  exeSize: number;
  exeMtimeMs: number;
  items: SettingDef[];
}

type DecodedKey =
  | { kind: "ignore" }
  | {
      kind:
        | "escape"
        | "ctrl+c"
        | "ctrl+r"
        | "ctrl+f"
        | "ctrl+u"
        | "enter"
        | "tab"
        | "shift+tab"
        | "space"
        | "backspace"
        | "delete"
        | "up"
        | "down"
        | "left"
        | "right"
        | "pageUp"
        | "pageDown";
    }
  | { kind: "text"; text: string };

// Resolve the active OMP agent directory. Forge standalone sets
// PI_CODING_AGENT_DIR; never fall back to the host profile when it is present.
const AGENT_DIR = (() => {
  const explicit = process.env.PI_CODING_AGENT_DIR?.trim();
  if (explicit) return path.resolve(explicit);
  return path.join(os.homedir(), process.env.PI_CONFIG_DIR || ".omp", "agent");
})();
const CONFIG_PATH = path.join(AGENT_DIR, "config.yml");
const DICT_PATH = path.join(AGENT_DIR, "settings-zh-dict.json");
const CACHE_PATH = path.join(AGENT_DIR, "cache", "settings-zh-catalog.json");

// Exact native OMP /settings page order from packages/coding-agent/src/ui/overlays/settings/pages.ts
const NATIVE_PAGES: Array<{ id: string; label: string; fallbackIcon: string; lead: string }> = [
  { id: "appearance", label: "外观", fallbackIcon: "◈", lead: "主题、输入框、状态栏以及对话与图片的渲染方式。" },
  { id: "model", label: "模型", fallbackIcon: "◎", lead: "思考推理、采样参数、系统提示词、重试策略与辅助模型。" },
  { id: "interaction", label: "交互", fallbackIcon: "⌘", lead: "输入控制、权限审批、系统通知、语音与启动自动更新。" },
  { id: "context", label: "上下文", fallbackIcon: "▤", lead: "模型可见的上下文范围，以及何时、如何压缩对话历史。" },
  { id: "memory", label: "记忆", fallbackIcon: "◉", lead: "OMP 跨会话记住的内容、自动学习与记忆库位置。" },
  { id: "files", label: "文件", fallbackIcon: "◫", lead: "文件读取、摘要、编辑方式以及 LSP 语言服务器。" },
  { id: "shell", label: "终端", fallbackIcon: "❯", lead: "Bash 终端工具、命令行为与 Eval 运行时环境。" },
  { id: "tools", label: "工具", fallbackIcon: "⚙", lead: "模型可用的内置工具开关、输出上限与外部集成。" },
  { id: "tasks", label: "任务", fallbackIcon: "☑", lead: "工作模式、子代理调度、Worktree 隔离与自定义命令。" },
  { id: "providers", label: "供应商", fallbackIcon: "☁", lead: "外部服务、API 协议、超时设置、并发限流与隐私选项。" },
];

// ── Kitty CSI-u + Bracketed Paste + Legacy Terminal Key Decoder ─────────────

function decodeTerminalKey(data: string, kb?: unknown): DecodedKey {
  if (!data) return { kind: "ignore" };

  // 0. Bracketed paste: ESC [ 200 ~ <text> ESC [ 201 ~
  if (data.startsWith("\x1b[200~")) {
    const inner = data.slice(6).replace(/\x1b\[201~$/, "").replace(/[\r\n]+/g, " ");
    const clean = inner.replace(/[\x00-\x1f\x7f]/g, "");
    return clean.length > 0 ? { kind: "text", text: clean } : { kind: "ignore" };
  }

  // 1. Kitty CSI u protocol:
  //    ESC [ <codepoint>[:shifted[:base]] [; <mods>[:eventType]] [; <textCodepoints>] u
  const kittyU = /^\x1b\[(\d+)(?::(\d+))?(?::\d+)*(?:;(\d+)(?::(\d+))?)?(?:;[0-9:]+)?u$/.exec(data);
  if (kittyU) {
    const code = Number(kittyU[1]);
    const shiftedCode = kittyU[2] ? Number(kittyU[2]) : undefined;
    const modBits = kittyU[3] ? Math.max(0, Number(kittyU[3]) - 1) : 0;
    const eventType = kittyU[4] ? Number(kittyU[4]) : 1;
    // Ignore key release events (eventType === 3)
    if (eventType === 3) return { kind: "ignore" };

    const shift = (modBits & 1) !== 0;
    const alt = (modBits & 2) !== 0;
    const ctrl = (modBits & 4) !== 0;

    if (code === 27) return { kind: "escape" };
    if (ctrl && (code === 99 || code === 67)) return { kind: "ctrl+c" };
    if (ctrl && (code === 114 || code === 82)) return { kind: "ctrl+r" };
    if (ctrl && (code === 102 || code === 70)) return { kind: "ctrl+f" };
    if (ctrl && (code === 117 || code === 85)) return { kind: "ctrl+u" };
    if (code === 13 || code === 10) return { kind: "enter" };
    if (code === 9) return { kind: shift ? "shift+tab" : "tab" };
    if (code === 127 || code === 8) return { kind: "backspace" };
    if (code === 32 && !ctrl && !alt) return { kind: "space" };
    if (!ctrl && !alt && code >= 32 && code <= 0x10ffff) {
      const cp = shift && shiftedCode && shiftedCode >= 32 ? shiftedCode : code;
      let ch = String.fromCodePoint(cp);
      if (shift && !shiftedCode && ch >= "a" && ch <= "z") ch = ch.toUpperCase();
      return { kind: "text", text: ch };
    }
    return { kind: "ignore" };
  }

  // 2. Kitty functional CSI with optional mods:eventType (arrows, PgUp, PgDn, Del, Shift+Tab)
  const kittyFunc = /^\x1b\[(\d+)(?:;(\d+)(?::(\d+))?)?([A-Za-z~])$/.exec(data);
  if (kittyFunc) {
    const p1 = Number(kittyFunc[1]);
    const eventType = kittyFunc[3] ? Number(kittyFunc[3]) : 1;
    const fin = kittyFunc[4];
    if (eventType === 3) return { kind: "ignore" };
    if (fin === "A") return { kind: "up" };
    if (fin === "B") return { kind: "down" };
    if (fin === "C") return { kind: "right" };
    if (fin === "D") return { kind: "left" };
    if (fin === "Z") return { kind: "shift+tab" };
    if (fin === "~") {
      if (p1 === 3) return { kind: "delete" };
      if (p1 === 5) return { kind: "pageUp" };
      if (p1 === 6) return { kind: "pageDown" };
    }
    return { kind: "ignore" };
  }

  // 3. Legacy VT100 / Windows Terminal sequences
  if (data === "\x03") return { kind: "ctrl+c" };
  if (data === "\x1b") return { kind: "escape" };
  if (data === "\x12") return { kind: "ctrl+r" };
  if (data === "\x06") return { kind: "ctrl+f" };
  if (data === "\x15") return { kind: "ctrl+u" };
  if (data === "\r" || data === "\n") return { kind: "enter" };
  if (data === "\t") return { kind: "tab" };
  if (data === "\x1b[Z") return { kind: "shift+tab" };
  if (data === " ") return { kind: "space" };
  if (data === "\x7f" || data === "\b") return { kind: "backspace" };
  if (data === "\x1b[A" || data === "\x1bOA") return { kind: "up" };
  if (data === "\x1b[B" || data === "\x1bOB") return { kind: "down" };
  if (data === "\x1b[C" || data === "\x1bOC") return { kind: "right" };
  if (data === "\x1b[D" || data === "\x1bOD") return { kind: "left" };
  if (data === "\x1b[5~") return { kind: "pageUp" };
  if (data === "\x1b[6~") return { kind: "pageDown" };
  if (data === "\x1b[3~") return { kind: "delete" };

  // 4. OMP KeybindingsManager fallback (handles any user-remapped keys)
  const kbMatches = (action: string): boolean => {
    try {
      const fn = (kb as { matches?: (d: string, a: string) => boolean })?.matches;
      return typeof fn === "function" ? Boolean(fn.call(kb, data, action)) : false;
    } catch {
      return false;
    }
  };
  if (kbMatches("app.interrupt")) return { kind: "ctrl+c" };
  if (kbMatches("tui.select.cancel")) return { kind: "escape" };
  if (kbMatches("tui.select.confirm")) return { kind: "enter" };
  if (kbMatches("tui.select.up")) return { kind: "up" };
  if (kbMatches("tui.select.down")) return { kind: "down" };
  if (kbMatches("tui.select.pageUp")) return { kind: "pageUp" };
  if (kbMatches("tui.select.pageDown")) return { kind: "pageDown" };

  // Ignore unknown escape/mouse sequences
  if (data.startsWith("\x1b")) return { kind: "ignore" };

  // Printable text (including Chinese IME)
  const clean = data.replace(/[\x00-\x1f\x7f]/g, "");
  if (clean.length > 0) return { kind: "text", text: clean };
  return { kind: "ignore" };
}

// ── ANSI & Display Width Helpers (uses Bun.stringWidth when available) ──────

const ANSI_RE = /\x1b\[[0-9;:?]*[ -/]*[@-~]/g;

function stripAnsi(s: string): string {
  return s.replace(ANSI_RE, "");
}

function isWideCodePoint(cp: number): boolean {
  return (
    (cp >= 0x1100 && cp <= 0x115f) ||
    cp === 0x2329 ||
    cp === 0x232a ||
    (cp >= 0x2e80 && cp <= 0x303e) ||
    (cp >= 0x3040 && cp <= 0xa4cf) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe10 && cp <= 0xfe19) ||
    (cp >= 0xfe30 && cp <= 0xfe6f) ||
    (cp >= 0xff00 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x1f300 && cp <= 0x1fbff) ||
    (cp >= 0x20000 && cp <= 0x3fffd)
  );
}

function displayWidth(s: string): number {
  const bunSW = (globalThis as { Bun?: { stringWidth?: (t: string) => number } }).Bun?.stringWidth;
  if (typeof bunSW === "function") return bunSW(s);
  const plain = stripAnsi(s);
  let w = 0;
  for (const ch of plain) {
    const cp = ch.codePointAt(0) ?? 0;
    if (cp < 0x20 || cp === 0x7f) continue;
    w += isWideCodePoint(cp) ? 2 : 1;
  }
  return w;
}

function truncatePlain(s: string, maxW: number, ellipsis = "…"): string {
  if (maxW <= 0) return "";
  if (displayWidth(s) <= maxW) return s;
  const ellW = ellipsis ? displayWidth(ellipsis) : 0;
  const target = Math.max(0, maxW - ellW);
  let out = "";
  let w = 0;
  for (const ch of s) {
    const cw = displayWidth(ch);
    if (w + cw > target) break;
    out += ch;
    w += cw;
  }
  return out + ellipsis;
}

function padRight(styled: string, targetW: number): string {
  const w = displayWidth(styled);
  if (w >= targetW) return styled;
  return styled + " ".repeat(targetW - w);
}

function clipStyled(styled: string, maxW: number): string {
  if (maxW <= 0) return "";
  if (displayWidth(styled) <= maxW) return styled;
  return truncatePlain(stripAnsi(styled), maxW);
}

function wrapPlain(text: string, maxW: number, maxLines: number): string[] {
  if (maxW <= 4) return [truncatePlain(text, maxW)];
  const lines: string[] = [];
  let cur = "";
  let curW = 0;
  const normalized = text.replace(/\s+/g, " ").trim();
  for (const ch of normalized) {
    const cw = displayWidth(ch);
    if (curW + cw > maxW) {
      lines.push(cur);
      if (lines.length >= maxLines) {
        lines[lines.length - 1] = truncatePlain(lines[lines.length - 1], maxW);
        return lines;
      }
      cur = ch === " " ? "" : ch;
      curW = ch === " " ? 0 : cw;
    } else {
      cur += ch;
      curW += cw;
    }
  }
  if (cur.length > 0 && lines.length < maxLines) lines.push(cur);
  return lines;
}

// ── Dictionary & Dynamic omp.exe Catalog Loader ─────────────────────────────

function loadZhDict(): ZhDict {
  try {
    const raw = fs.readFileSync(DICT_PATH, "utf-8");
    const parsed = JSON.parse(raw) as Partial<ZhDict>;
    return {
      version: parsed.version ?? 1,
      tabs: parsed.tabs ?? {},
      groups: parsed.groups ?? {},
      items: parsed.items ?? {},
      fallbackCatalog: parsed.fallbackCatalog,
    };
  } catch {
    return { version: 1, tabs: {}, groups: {}, items: {} };
  }
}

function extractCatalogFromExe(exePath: string): SettingDef[] {
  const buf = fs.readFileSync(exePath);
  const marker = Buffer.from('id: "compaction.idleEnabled"');
  const anchor = buf.indexOf(marker);
  if (anchor < 0) return [];
  const sliceStart = Math.max(0, anchor - 6_000_000);
  const sliceEnd = Math.min(buf.length, anchor + 24_000_000);
  const text = buf.subarray(sliceStart, sliceEnd).toString("utf-8");

  const out: SettingDef[] = [];
  const seen = new Set<string>();
  const re = /\b[a-zA-Z_$][\w$]*\(\{\s*id:\s*"([a-zA-Z0-9_.-]+)"/g;
  let m: RegExpExecArray | null;

  while ((m = re.exec(text)) !== null) {
    const sid = m[1];
    if (seen.has(sid)) continue;
    const braceStart = text.indexOf("{", m.index);
    if (braceStart < 0) continue;
    let depth = 0;
    let inStr: string | null = null;
    let esc = false;
    let end = braceStart;
    const limit = Math.min(text.length, braceStart + 4000);
    for (let k = braceStart; k < limit; k++) {
      const ch = text[k];
      if (inStr) {
        if (esc) esc = false;
        else if (ch === "\\") esc = true;
        else if (ch === inStr) inStr = null;
      } else {
        if (ch === '"' || ch === "'" || ch === "`") inStr = ch;
        else if (ch === "{") depth++;
        else if (ch === "}") {
          depth--;
          if (depth === 0) {
            end = k + 1;
            break;
          }
        }
      }
    }
    const block = text.slice(braceStart, end);
    if (!block.includes("ui:") || !block.includes("tab:")) continue;

    const pick = (r: RegExp): string => {
      const mm = r.exec(block);
      return mm ? mm[1].replace(/\\"/g, '"').replace(/\\n/g, " ") : "";
    };
    const typ = pick(/type:\s*"([^"]+)"/) || "string";
    const tab = pick(/tab:\s*"([^"]+)"/) || "interaction";
    const group = pick(/group:\s*"([^"]+)"/) || "General";
    const label = pick(/label:\s*"((?:\\.|[^"\\])*)"/) || sid;
    const description = pick(/description:\s*"((?:\\.|[^"\\])*)"/);

    const values: string[] = [];
    const valsM = /values:\s*\[([^\]]*)\]/.exec(block);
    if (valsM) {
      const vr = /"((?:\\.|[^"\\])*)"/g;
      let vm: RegExpExecArray | null;
      while ((vm = vr.exec(valsM[1])) !== null) values.push(vm[1]);
    }

    const options: SettingOption[] = [];
    const optsM = /options:\s*\[([\s\S]*?)\]/.exec(block);
    if (optsM) {
      const or = /value:\s*(?:"([^"]*)"|([0-9.-]+|true|false))\s*,\s*label:\s*"([^"]*)"/g;
      let om: RegExpExecArray | null;
      while ((om = or.exec(optsM[1])) !== null) {
        options.push({ value: om[1] !== undefined ? om[1] : om[2], label: om[3] });
      }
    }

    const defM = /\bdefault:\s*(true|false|-?\d+(?:\.\d+)?|"[^"]*"|\[[^\]]*\]|undefined)/.exec(block);
    const defaultVal = defM ? defM[1] : null;

    seen.add(sid);
    out.push({ id: sid, type: typ, tab, group, label, description, defaultVal, values, options });
  }
  return out;
}

function loadCatalog(dict: ZhDict, forceRescan = false): { items: SettingDef[]; source: string } {
  const exePath = process.execPath;
  let stat: fs.Stats | null = null;
  try {
    stat = fs.statSync(exePath);
  } catch {
    stat = null;
  }

  if (!forceRescan && stat) {
    try {
      const cached = JSON.parse(fs.readFileSync(CACHE_PATH, "utf-8")) as CatalogCache;
      if (
        cached.exePath === exePath &&
        cached.exeSize === stat.size &&
        Math.abs(cached.exeMtimeMs - stat.mtimeMs) < 1000 &&
        Array.isArray(cached.items) &&
        cached.items.length > 50
      ) {
        return { items: cached.items, source: "cache" };
      }
    } catch {
      // rebuild cache
    }
  }

  if (stat && path.basename(exePath).toLowerCase().includes("omp")) {
    try {
      const extracted = extractCatalogFromExe(exePath);
      if (extracted.length > 50) {
        try {
          fs.mkdirSync(path.dirname(CACHE_PATH), { recursive: true });
          fs.writeFileSync(
            CACHE_PATH,
            JSON.stringify({ exePath, exeSize: stat.size, exeMtimeMs: stat.mtimeMs, items: extracted }),
            "utf-8",
          );
        } catch {
          // ignore cache write failure
        }
        return { items: extracted, source: "exe" };
      }
    } catch {
      // fall through
    }
  }

  if (Array.isArray(dict.fallbackCatalog) && dict.fallbackCatalog.length > 0) {
    return { items: dict.fallbackCatalog, source: "dict" };
  }
  return { items: [], source: "empty" };
}

// ── config.yml Read / Write & Live Reload Sync ──────────────────────────────

function readConfigObject(): Record<string, unknown> {
  try {
    const raw = fs.readFileSync(CONFIG_PATH, "utf-8");
    const bunYaml = (globalThis as { Bun?: { YAML?: { parse: (s: string) => unknown } } }).Bun?.YAML;
    if (bunYaml?.parse) {
      const parsed = bunYaml.parse(raw);
      return parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : {};
    }
  } catch {
    // ignore
  }
  return {};
}

function getNested(obj: Record<string, unknown>, dottedId: string): unknown {
  const parts = dottedId.split(".");
  let cur: unknown = obj;
  for (const p of parts) {
    if (!cur || typeof cur !== "object" || Array.isArray(cur)) return undefined;
    cur = (cur as Record<string, unknown>)[p];
  }
  return cur;
}

function setNested(obj: Record<string, unknown>, dottedId: string, val: unknown): void {
  const parts = dottedId.split(".");
  let cur: Record<string, unknown> = obj;
  for (let i = 0; i < parts.length - 1; i++) {
    const p = parts[i];
    if (!cur[p] || typeof cur[p] !== "object" || Array.isArray(cur[p])) cur[p] = {};
    cur = cur[p] as Record<string, unknown>;
  }
  cur[parts[parts.length - 1]] = val;
}

function deleteNested(obj: Record<string, unknown>, dottedId: string): boolean {
  const parts = dottedId.split(".");
  const trail: Array<{ parent: Record<string, unknown>; key: string }> = [];
  let cur: unknown = obj;
  for (let i = 0; i < parts.length - 1; i++) {
    if (!cur || typeof cur !== "object" || Array.isArray(cur)) return false;
    trail.push({ parent: cur as Record<string, unknown>, key: parts[i] });
    cur = (cur as Record<string, unknown>)[parts[i]];
  }
  if (!cur || typeof cur !== "object" || Array.isArray(cur)) return false;
  const leaf = cur as Record<string, unknown>;
  const last = parts[parts.length - 1];
  if (!(last in leaf)) return false;
  delete leaf[last];
  for (let i = trail.length - 1; i >= 0; i--) {
    const { parent, key } = trail[i];
    const child = parent[key];
    if (child && typeof child === "object" && !Array.isArray(child) && Object.keys(child).length === 0) {
      delete parent[key];
    } else {
      break;
    }
  }
  return true;
}

function formatYamlKey(key: string): string {
  if (/^[A-Za-z_][A-Za-z0-9_-]*$/.test(key) && !/^(true|false|null|yes|no|on|off|~)$/i.test(key)) {
    return key;
  }
  return JSON.stringify(key);
}

function formatYamlScalar(val: unknown): string {
  if (val === null || val === undefined) return "null";
  if (typeof val === "boolean" || typeof val === "number") return String(val);
  if (typeof val === "string") {
    if (
      val.length > 0 &&
      !/^\s|\s$/.test(val) &&
      !/[:#{}[\],&*?|>!%@`'"\\]/.test(val) &&
      !/[\r\n\t]/.test(val) &&
      !/^(true|false|null|yes|no|on|off|~|-?\d+(\.\d+)?)$/i.test(val)
    ) {
      return val;
    }
    return JSON.stringify(val);
  }
  return JSON.stringify(val);
}

function dumpYaml(val: unknown, indent = 0): string {
  const pad = " ".repeat(indent);
  if (Array.isArray(val)) {
    if (val.length === 0) return "[]";
    return val
      .map(item => (item && typeof item === "object" ? `${pad}-\n${dumpYaml(item, indent + 2)}` : `${pad}- ${formatYamlScalar(item)}`))
      .join("\n");
  }
  if (val && typeof val === "object") {
    const entries = Object.entries(val as Record<string, unknown>).filter(([, v]) => v !== undefined);
    if (entries.length === 0) return "{}";
    return entries
      .map(([k, v]) => {
        const fk = formatYamlKey(k);
        if (Array.isArray(v)) return v.length === 0 ? `${pad}${fk}: []` : `${pad}${fk}:\n${dumpYaml(v, indent + 2)}`;
        if (v && typeof v === "object") {
          return Object.keys(v as Record<string, unknown>).length === 0
            ? `${pad}${fk}: {}`
            : `${pad}${fk}:\n${dumpYaml(v, indent + 2)}`;
        }
        return `${pad}${fk}: ${formatYamlScalar(v)}`;
      })
      .join("\n");
  }
  return `${pad}${formatYamlScalar(val)}`;
}

async function saveConfigAndSync(cfg: Record<string, unknown>): Promise<boolean> {
  const yamlText = dumpYaml(cfg, 0) + "\n";
  const tmpPath = `${CONFIG_PATH}.zh-tmp-${process.pid}-${Date.now()}`;
  fs.mkdirSync(path.dirname(CONFIG_PATH), { recursive: true });
  fs.writeFileSync(tmpPath, yamlText, "utf-8");
  fs.renameSync(tmpPath, CONFIG_PATH);
  try {
    const mgr = ompSettings as { reloadFromDisk?: (opts?: { includeParents?: boolean }) => Promise<void> };
    if (typeof mgr?.reloadFromDisk === "function") {
      await mgr.reloadFromDisk({ includeParents: true });
      return true;
    }
  } catch {
    // non-fatal
  }
  return false;
}

function parseDefaultDisplay(def: SettingDef): string {
  if (def.defaultVal === null || def.defaultVal === "undefined") return "未设";
  if (def.type === "boolean") return def.defaultVal === "true" ? "开启" : "关闭";
  if (def.defaultVal.startsWith('"') && def.defaultVal.endsWith('"')) return def.defaultVal.slice(1, -1);
  return def.defaultVal;
}

function parseDefaultJs(def: SettingDef): unknown {
  if (def.defaultVal === null || def.defaultVal === "undefined") return undefined;
  if (def.defaultVal === "true") return true;
  if (def.defaultVal === "false") return false;
  if (/^-?\d+(?:\.\d+)?$/.test(def.defaultVal)) return Number(def.defaultVal);
  if (def.defaultVal.startsWith('"') && def.defaultVal.endsWith('"')) return def.defaultVal.slice(1, -1);
  return def.defaultVal;
}

function isValueChanged(def: SettingDef, configuredVal: unknown): boolean {
  if (configuredVal === undefined) return false;
  const defJs = parseDefaultJs(def);
  if (Array.isArray(configuredVal) && Array.isArray(defJs)) {
    return JSON.stringify(configuredVal) !== JSON.stringify(defJs);
  }
  return !Object.is(configuredVal, defJs);
}

function formatEffectiveValue(def: SettingDef, configuredVal: unknown): { text: string; changed: boolean } {
  const changed = isValueChanged(def, configuredVal);
  const eff = configuredVal !== undefined ? configuredVal : parseDefaultJs(def);
  if (def.type === "boolean") {
    return { text: eff === true ? "开启" : "关闭", changed };
  }
  if (eff === undefined || eff === null || eff === "") {
    return { text: "未设置", changed };
  }
  const s = typeof eff === "object" ? JSON.stringify(eff) : String(eff);
  const opt = def.options.find(o => String(o.value) === s);
  return { text: opt && opt.label !== s ? `${s} (${opt.label})` : s, changed };
}

// ── Native-Style Grouped Row Model ──────────────────────────────────────────

type FlatRow =
  | { heading: true; groupKey: string; groupTitle: string; pageId: string }
  | { heading: false; groupKey: string; groupTitle: string; pageId: string; item: SettingDef };

interface GroupSpan {
  key: string;
  title: string;
  firstRow: number;
  lastRow: number;
  headingRow: number;
}

// ── Theme Adapter (mirrors native packages/tui/src/term/painters/prefs.ts) ─

interface NativeBox {
  topLeft: string;
  topRight: string;
  bottomLeft: string;
  bottomRight: string;
  horizontal: string;
  vertical: string;
  teeLeft: string;
  teeRight: string;
}

function createThemeHelpers(theme: unknown) {
  const t = theme as {
    fg?: (c: string, s: string) => string;
    bg?: (c: string, s: string) => string;
    style?: (k: string, s: string) => string;
    bold?: (s: string) => string;
    underline?: (s: string) => string;
    symbols?: {
      box?: Partial<NativeBox>;
      symbol?: (k: string) => string;
      icon?: (k: string) => string;
    };
  };

  const fg = (color: string, s: string): string => {
    try {
      if (typeof t?.fg === "function") return t.fg(color, s);
    } catch {
      // fallback
    }
    return s;
  };

  const bg = (color: string, s: string): string => {
    try {
      if (typeof t?.bg === "function") return t.bg(color, s);
    } catch {
      // fallback
    }
    return `\x1b[7m${s}\x1b[27m`;
  };

  const strong = (s: string): string => {
    try {
      if (typeof t?.style === "function") return t.style("strong", s);
      if (typeof t?.bold === "function") return t.bold(s);
    } catch {
      // fallback
    }
    return `\x1b[1m${s}\x1b[22m`;
  };

  const underline = (s: string): string => {
    try {
      if (typeof t?.style === "function") return t.style("underline", s);
      if (typeof t?.underline === "function") return t.underline(s);
    } catch {
      // fallback
    }
    return `\x1b[4m${s}\x1b[24m`;
  };

  const rawBox = t?.symbols?.box;
  const box: NativeBox = {
    topLeft: rawBox?.topLeft || "╭",
    topRight: rawBox?.topRight || "╮",
    bottomLeft: rawBox?.bottomLeft || "╰",
    bottomRight: rawBox?.bottomRight || "╯",
    horizontal: rawBox?.horizontal || "─",
    vertical: rawBox?.vertical || "│",
    teeLeft: rawBox?.teeLeft || "┤",
    teeRight: rawBox?.teeRight || "├",
  };

  const navCursor = (): string => {
    try {
      return t?.symbols?.symbol?.("nav.cursor") || "❯";
    } catch {
      return "❯";
    }
  };

  const searchIcon = (): string => {
    try {
      return t?.symbols?.icon?.("search") || "⌕";
    } catch {
      return "⌕";
    }
  };

  const tabIcon = (pageId: string, fallback: string): string => {
    try {
      const sym = t?.symbols?.symbol?.(`tab.${pageId}`);
      if (sym) return sym;
      const ic = t?.symbols?.icon?.(pageId === "plugins" ? "package" : pageId);
      if (ic) return ic;
    } catch {
      // fallback
    }
    return fallback;
  };

  return { fg, bg, strong, underline, box, navCursor, searchIcon, tabIcon };
}

// ── Main Extension Registration ─────────────────────────────────────────────

export default function (pi: ExtensionAPI) {
  const openSettingsZh = async (
    ctx: Parameters<Parameters<ExtensionAPI["registerCommand"]>[1]["handler"]>[1],
    initialQuery = "",
  ) => {
    const dict = loadZhDict();
    let { items: catalog, source: catalogSource } = loadCatalog(dict, false);
    if (catalog.length === 0) {
      ctx.ui.notify("未找到 OMP 设置目录，请确认 settings-zh-dict.json 存在。", "error");
      return;
    }

    let cfg = readConfigObject();

    // Exact native 10-page order + any future unknown tabs appended automatically
    const presentTabs = new Set(catalog.map(x => x.tab));
    const pages = NATIVE_PAGES.filter(p => presentTabs.has(p.id));
    for (const tabId of presentTabs) {
      if (!pages.some(p => p.id === tabId)) {
        pages.push({ id: tabId, label: dict.tabs[tabId] || tabId, fallbackIcon: "•", lead: `官方新增分类 (${tabId})` });
      }
    }

    if (!ctx.hasUI) {
      ctx.ui.notify("中文设置面板仅支持交互式 TUI 模式。", "warning");
      return;
    }

    await ctx.ui.custom<void>(
      (tui, theme, kb, done) => {
        const th = createThemeHelpers(theme);

        let pageIdx = 0; // starts on "外观" (appearance), identical to native /settings
        let selectedId: string | null = null;
        let sectionFocus = false; // Tab toggles focus between left group sidebar & right settings list
        let searchQuery = initialQuery.trim();
        let onlyModified = false;
        let subMode: "none" | "pick" | "edit" = "none";
        let editBuffer = "";
        let pickOptions: Array<{ value: string; label: string }> = [];
        let pickIdx = 0;
        let pickFilter = "";
        let toastMsg = "";
        let busy = false;

        const getZhLabel = (d: SettingDef): string => dict.items[d.id]?.label || d.label;
        const getZhDesc = (d: SettingDef): string => dict.items[d.id]?.description || d.description || "（官方新增项，暂无中文说明）";
        const isTranslated = (d: SettingDef): boolean => Boolean(dict.items[d.id]?.label);
        const getGroupZh = (g: string): string => dict.groups[g] || g || "常规";
        const getPageMeta = (tabId: string) => pages.find(p => p.id === tabId);

        const buildModel = (): {
          flat: FlatRow[];
          groups: GroupSpan[];
          selectable: number[];
          pageHitCounts: Map<string, number>;
        } => {
          const searching = searchQuery.trim().length > 0;
          const q = searchQuery.trim().toLowerCase();
          const curPage = pages[pageIdx];
          const pageHitCounts = new Map<string, number>();

          const matched = catalog.filter(d => {
            if (onlyModified && !isValueChanged(d, getNested(cfg, d.id))) return false;
            if (!searching && !onlyModified && curPage && d.tab !== curPage.id) return false;
            if (!q) return true;
            const pm = getPageMeta(d.tab);
            const hay = `${d.id} ${d.label} ${d.description} ${getZhLabel(d)} ${getZhDesc(d)} ${d.group} ${getGroupZh(d.group)} ${pm?.label ?? d.tab}`.toLowerCase();
            return q.split(/\s+/).every(tok => hay.includes(tok));
          });

          const flat: FlatRow[] = [];
          const groups: GroupSpan[] = [];
          const selectable: number[] = [];

          if (searching || onlyModified) {
            // Exact native search mode (Kse): group by page with icon + page label heading
            const byPage = new Map<string, SettingDef[]>();
            for (const p of pages) byPage.set(p.id, []);
            for (const item of matched) {
              let arr = byPage.get(item.tab);
              if (!arr) {
                arr = [];
                byPage.set(item.tab, arr);
              }
              arr.push(item);
            }
            for (const [pid, items] of byPage) {
              if (items.length === 0) continue;
              pageHitCounts.set(pid, items.length);
              const pm = getPageMeta(pid);
              const ic = th.tabIcon(pid, pm?.fallbackIcon ?? "•");
              const title = `${ic} ${pm?.label ?? pid}`;
              const headingRow = flat.length;
              flat.push({ heading: true, groupKey: `__tab:${pid}`, groupTitle: title, pageId: pid });
              const firstRow = flat.length;
              for (const item of items) {
                selectable.push(flat.length);
                flat.push({ heading: false, groupKey: `__tab:${pid}`, groupTitle: title, pageId: pid, item });
              }
              groups.push({ key: `__tab:${pid}`, title, firstRow, lastRow: flat.length - 1, headingRow });
            }
          } else {
            // Normal page browse: preserve exact native group order within page
            const bucketMap = new Map<string, { title: string; items: SettingDef[] }>();
            for (const item of matched) {
              const gZh = getGroupZh(item.group);
              let b = bucketMap.get(item.group);
              if (!b) {
                b = { title: gZh, items: [] };
                bucketMap.set(item.group, b);
              }
              b.items.push(item);
            }
            for (const [key, b] of bucketMap) {
              const headingRow = flat.length;
              flat.push({ heading: true, groupKey: key, groupTitle: b.title, pageId: curPage?.id ?? "" });
              const firstRow = flat.length;
              for (const item of b.items) {
                selectable.push(flat.length);
                flat.push({ heading: false, groupKey: key, groupTitle: b.title, pageId: curPage?.id ?? "", item });
              }
              groups.push({ key, title: b.title, firstRow, lastRow: flat.length - 1, headingRow });
            }
          }

          return { flat, groups, selectable, pageHitCounts };
        };

        const resolveSelectedRowIdx = (flat: FlatRow[], selectable: number[]): number => {
          if (selectable.length === 0) return -1;
          if (selectedId) {
            const found = flat.findIndex(r => !r.heading && r.item.id === selectedId);
            if (found >= 0) return found;
          }
          const first = selectable[0];
          const r = flat[first];
          if (r && !r.heading) selectedId = r.item.id;
          return first;
        };

        const findActiveGroupIdx = (groups: GroupSpan[], rowIdx: number): number => {
          if (groups.length === 0 || rowIdx < 0) return 0;
          for (let i = groups.length - 1; i >= 0; i--) {
            if (groups[i].firstRow <= rowIdx) return i;
          }
          return 0;
        };

        const getTerminalSize = (): { rows: number; cols: number } => {
          try {
            const sz = (tui as { size?: () => { rows: number; columns: number } }).size?.();
            if (sz && sz.rows > 0 && sz.columns > 0) return { rows: sz.rows, cols: sz.columns };
          } catch {
            // fallback
          }
          return { rows: process.stdout.rows || 34, cols: process.stdout.columns || 110 };
        };

        const commitValue = (item: SettingDef, newVal: unknown, labelText: string): void => {
          if (busy) return;
          busy = true;
          setNested(cfg, item.id, newVal);
          saveConfigAndSync(cfg)
            .then(reloaded => {
              toastMsg = `✓ 已保存 ${getZhLabel(item)} = ${labelText}${reloaded ? " (已同步)" : ""}`;
            })
            .catch(err => {
              toastMsg = `✗ 保存失败: ${err instanceof Error ? err.message : String(err)}`;
            })
            .finally(() => {
              busy = false;
              tui.requestRender();
            });
        };

        const resetItem = (item: SettingDef): void => {
          if (busy) return;
          if (!deleteNested(cfg, item.id)) {
            toastMsg = `• ${getZhLabel(item)} 当前已是默认值`;
            tui.requestRender();
            return;
          }
          busy = true;
          saveConfigAndSync(cfg)
            .then(reloaded => {
              toastMsg = `↺ 已恢复默认: ${getZhLabel(item)}${reloaded ? " (已同步)" : ""}`;
            })
            .catch(err => {
              toastMsg = `✗ 恢复默认失败: ${err instanceof Error ? err.message : String(err)}`;
            })
            .finally(() => {
              busy = false;
              tui.requestRender();
            });
        };

        const openEditorForItem = (item: SettingDef): void => {
          const curVal = getNested(cfg, item.id);
          const eff = curVal !== undefined ? curVal : parseDefaultJs(item);

          if (item.type === "boolean") {
            const next = !(eff === true);
            commitValue(item, next, next ? "开启" : "关闭");
            return;
          }

          if (item.values.length > 0 || item.options.length > 0) {
            pickOptions =
              item.options.length > 0
                ? item.options.map(o => ({ value: String(o.value), label: o.label === String(o.value) ? o.label : `${o.value}  (${o.label})` }))
                : item.values.map(v => ({ value: v, label: v }));
            const effStr = eff === undefined || eff === null ? "" : String(eff);
            const idx = pickOptions.findIndex(o => o.value === effStr);
            pickIdx = idx >= 0 ? idx : 0;
            pickFilter = "";
            subMode = "pick";
            tui.requestRender();
            return;
          }

          editBuffer = eff === undefined || eff === null ? "" : String(eff);
          subMode = "edit";
          tui.requestRender();
        };

        const getFilteredPickOptions = (): Array<{ value: string; label: string }> => {
          const q = pickFilter.trim().toLowerCase();
          if (!q) return pickOptions;
          return pickOptions.filter(o => `${o.value} ${o.label}`.toLowerCase().includes(q));
        };

        // ── Native-Identical Painter Helpers (mirrors prefs.ts Q/B/N/zse/TTe/Zpt/eft) ──

        const paintTopBorder = (W: number, title: string): string => {
          const b = th.box;
          const inner = Math.max(0, W - 2);
          const lbl = truncatePlain(` ${title} `, Math.max(0, inner - 2));
          const rightFill = Math.max(0, inner - 1 - displayWidth(lbl));
          return (
            th.fg("border", b.topLeft + b.horizontal) +
            th.strong(th.fg("accent", lbl)) +
            th.fg("border", b.horizontal.repeat(rightFill) + b.topRight)
          );
        };

        const paintRuleBorder = (W: number, left: string, right: string): string => {
          return th.fg("border", left + th.box.horizontal.repeat(Math.max(0, W - 2)) + right);
        };

        const paintBoxRow = (content: string, W: number): string => {
          const v = th.fg("border", th.box.vertical);
          const inner = Math.max(0, W - 4);
          const fitted = padRight(clipStyled(content, inner), inner);
          return `${v} ${fitted} ${v}`;
        };

        const paintTabStrip = (
          innerW: number,
          searching: boolean,
          activePageId: string,
          pageHitCounts: Map<string, number>,
        ): string[] => {
          type TabItem = { id: string; label: string; short: string; muted?: boolean };
          let items: TabItem[];

          if (searching || onlyModified) {
            const hits: TabItem[] = [];
            const misses: TabItem[] = [];
            for (const p of pages) {
              const ic = th.tabIcon(p.id, p.fallbackIcon);
              const cnt = pageHitCounts.get(p.id) ?? 0;
              if (cnt > 0) {
                hits.push({ id: p.id, label: `${ic} ${p.label} (${cnt})`, short: `${ic} ${cnt}` });
              } else {
                misses.push({ id: p.id, label: `${ic} ${p.label}`, short: ic, muted: true });
              }
            }
            items = [...hits, ...misses];
          } else {
            items = pages.map(p => {
              const ic = th.tabIcon(p.id, p.fallbackIcon);
              return { id: p.id, label: `${ic} ${p.label}`, short: ic };
            });
          }

          const activeIdx = Math.max(0, items.findIndex(it => it.id === activePageId));
          const styleTab = (it: TabItem, idx: number, txt: string): string => {
            if (it.muted) return th.fg("dim", txt);
            if (idx === activeIdx) return th.strong(th.bg("selectedBg", th.fg("text", txt)));
            return th.fg("muted", txt);
          };

          const buildPieces = (labels: string[]) => {
            const out: string[] = [];
            for (let i = 0; i < items.length; i++) {
              out.push(styleTab(items[i], i, ` ${labels[i]} `));
              if (i < items.length - 1) out.push("  ");
            }
            return out;
          };

          const labels = items.map(it => it.label);
          let pieces = buildPieces(labels);
          const totalW = (arr: string[]) => arr.reduce((acc, s) => acc + displayWidth(s), 0);

          // Native zse: collapse farthest inactive tabs to short icon before wrapping
          if (totalW(pieces) > innerW) {
            const order = items
              .map((_, i) => i)
              .filter(i => i !== activeIdx)
              .sort((a, b) => Math.abs(b - activeIdx) - Math.abs(a - activeIdx));
            for (const idx of order) {
              labels[idx] = items[idx].short;
              pieces = buildPieces(labels);
              if (totalW(pieces) <= innerW) break;
            }
          }

          const rows: string[] = [];
          let cur = "";
          let curW = 0;
          for (const piece of pieces) {
            const pw = displayWidth(piece);
            if (pw <= 0) continue;
            if (curW > 0 && curW + pw > innerW) {
              rows.push(cur);
              cur = piece.trim() === "" ? "" : piece;
              curW = piece.trim() === "" ? 0 : pw;
            } else {
              cur += piece;
              curW += pw;
            }
          }
          if (cur) rows.push(cur);
          return rows.length > 0 ? rows : [""];
        };

        const addScrollbar = (
          rows: string[],
          totalCount: number,
          scrollStart: number,
          paneW: number,
          viewH: number,
          trackColor = "dim",
        ): string[] => {
          const hasScroll = totalCount > viewH;
          const contentW = Math.max(0, paneW - (hasScroll ? 1 : 0));
          let thumbTop = 0;
          let thumbEnd = viewH;
          if (hasScroll) {
            const thumbSize = Math.max(1, Math.min(Math.floor((viewH * viewH) / totalCount), viewH));
            const maxStart = Math.max(0, totalCount - viewH);
            const clampedStart = Math.max(0, Math.min(scrollStart, maxStart));
            thumbTop = maxStart === 0 ? 0 : Math.round((clampedStart / maxStart) * (viewH - thumbSize));
            thumbEnd = thumbTop + thumbSize;
          }
          const out: string[] = [];
          for (let i = 0; i < viewH; i++) {
            const line = padRight(clipStyled(rows[i] ?? "", contentW), contentW);
            if (!hasScroll) {
              out.push(line);
            } else {
              const glyph = i >= thumbTop && i < thumbEnd ? th.fg("accent", "█") : th.fg(trackColor, "│");
              out.push(line + glyph);
            }
          }
          return out;
        };

        const paintSettingRow = (
          row: FlatRow,
          opts: {
            selected: boolean;
            labelWidth: number;
            width: number;
            dimmed: boolean;
            headingCursor: boolean;
          },
        ): string => {
          const cur = th.fg("accent", `${th.navCursor()} `);
          if (row.heading) {
            const ptr = opts.headingCursor ? cur : "  ";
            const styled = opts.dimmed
              ? th.fg("dim", th.underline(row.groupTitle))
              : th.fg("muted", th.strong(th.underline(row.groupTitle)));
            return clipStyled(`${ptr}${styled}`, opts.width);
          }

          const item = row.item;
          const ptr = opts.selected ? cur : "  ";
          const ptrW = displayWidth(th.navCursor()) + 1;
          const badge = isTranslated(item) ? "" : "[新] ";
          const rawLabel = truncatePlain(`${badge}${getZhLabel(item)}`, opts.labelWidth);
          const padMid = " ".repeat(Math.max(0, opts.labelWidth - displayWidth(rawLabel)));

          const valInfo = formatEffectiveValue(item, getNested(cfg, item.id));
          const valMaxW = Math.max(4, opts.width - ptrW - opts.labelWidth - 2 - 2);
          const rawVal = truncatePlain(valInfo.text, valMaxW, "");

          if (opts.dimmed && !opts.selected) {
            return th.fg("dim", clipStyled(`  ${rawLabel}${padMid}  ${rawVal}`, opts.width));
          }

          const styledLabel = valInfo.changed
            ? th.fg("statusLineGitDirty", rawLabel)
            : opts.selected
              ? th.fg("accent", rawLabel)
              : rawLabel;
          const styledVal = valInfo.changed
            ? th.fg("statusLineGitDirty", rawVal)
            : opts.selected
              ? th.fg("accent", rawVal)
              : th.fg("muted", rawVal);

          return clipStyled(`${ptr}${styledLabel}${padMid}  ${styledVal}`, opts.width);
        };

        return {
          invalidate() {
            // stateless render
          },

          render(width: number): string[] {
            const { rows: termRows } = getTerminalSize();
            const W = Math.max(60, width);
            const H = Math.max(16, termRows);
            const innerW = Math.max(10, W - 4);
            const searching = searchQuery.trim().length > 0;

            const { flat, groups, selectable, pageHitCounts } = buildModel();
            const selRowIdx = resolveSelectedRowIdx(flat, selectable);
            const selRow = selRowIdx >= 0 ? flat[selRowIdx] : null;
            const selItem = selRow && !selRow.heading ? selRow.item : null;
            const activeGrpIdx = findActiveGroupIdx(groups, selRowIdx);

            // Active tab highlights current page (or matched page when searching)
            const activePageId =
              searching || onlyModified
                ? (selRow?.pageId ?? pages[pageIdx]?.id ?? "appearance")
                : (pages[pageIdx]?.id ?? "appearance");

            // 1. Top Border + Tab Strip (mirrors native an())
            const modCount = catalog.filter(d => isValueChanged(d, getNested(cfg, d.id))).length;
            const boxTitle = onlyModified
              ? `设置 · 仅看已修改 (${modCount})`
              : `设置 · 中文 (${catalog.length}项 · 已改${modCount})`;
            const tabRows = paintTabStrip(innerW, searching, activePageId, pageHitCounts);

            // Overhead: 1 top + tabRows.length + 1 rule + (searching ? 1 : 0) + 1 bottom rule + 1 hints + 1 bottom border
            const overhead = 1 + tabRows.length + 1 + (searching ? 1 : 0) + 3;
            const bodyH = Math.max(7, H - overhead);
            const listH = Math.max(3, bodyH - 4); // exact native: reserve 4 lines for blank + 3-line description footer

            const bodyLines: string[] = [];

            if (subMode === "pick" && selItem) {
              // Exact native option picker layout (nn + G)
              const opts = getFilteredPickOptions();
              if (pickIdx >= opts.length) pickIdx = Math.max(0, opts.length - 1);
              bodyLines.push(th.strong(th.fg("accent", getZhLabel(selItem))) + th.fg("dim", `  (${selItem.label} · ${selItem.id})`));
              bodyLines.push("");
              for (const dl of wrapPlain(getZhDesc(selItem), innerW, 2)) {
                bodyLines.push(th.fg("muted", dl));
              }
              bodyLines.push("");
              if (pickFilter) {
                bodyLines.push(` ${th.fg("accent", th.searchIcon())} ${th.strong(pickFilter)}\x1b[7m \x1b[27m`);
              }
              const maxVis = Math.max(3, Math.min(10, bodyH - bodyLines.length - 3));
              const visCount = Math.min(opts.length, maxVis);
              const start = Math.max(0, Math.min(pickIdx - Math.floor((visCount - 1) / 2), Math.max(0, opts.length - visCount)));
              const curVal = getNested(cfg, selItem.id);
              const effStr = String(curVal !== undefined ? curVal : (parseDefaultJs(selItem) ?? ""));
              const rawOptRows: string[] = [];
              if (opts.length === 0) {
                rawOptRows.push(th.fg("muted", "  没有匹配的选项"));
              } else {
                const cur = `${th.navCursor()} `;
                for (let k = start; k < start + visCount && k < opts.length; k++) {
                  const o = opts[k];
                  const isSel = k === pickIdx;
                  const isCur = o.value === effStr;
                  const mark = isCur ? " ●" : "";
                  const text = truncatePlain(o.label + mark, innerW - 5);
                  rawOptRows.push(isSel ? th.fg("accent", `${cur}${text}`) : `  ${text}`);
                }
              }
              bodyLines.push(...addScrollbar(rawOptRows, opts.length, start, innerW, Math.max(1, visCount), "muted"));
              if (opts.length > visCount) {
                bodyLines.push(th.fg("muted", "  直接输入即可筛选选项"));
              }
              bodyLines.push("");
              bodyLines.push(th.fg("dim", "  Enter 确认选择 · ↑/↓ 移动 · 直接输入筛选 · Esc 返回"));
            } else if (subMode === "edit" && selItem) {
              // Exact native text/number editor layout (on + G)
              bodyLines.push(th.strong(th.fg("accent", getZhLabel(selItem))) + th.fg("dim", `  (${selItem.label} · ${selItem.id})`));
              bodyLines.push("");
              for (const dl of wrapPlain(getZhDesc(selItem), innerW, 2)) {
                bodyLines.push(th.fg("muted", dl));
              }
              bodyLines.push("");
              bodyLines.push(th.fg("dim", `  类型: ${selItem.type}  ·  默认值: ${parseDefaultDisplay(selItem)}`));
              bodyLines.push(`> ${editBuffer}\x1b[7m \x1b[27m`);
              bodyLines.push("");
              bodyLines.push(th.fg("dim", "  Enter 保存 · 留空回车恢复默认 · Ctrl+U 清空 · Esc 取消"));
            } else if (flat.length === 0) {
              bodyLines.push(th.fg("dim", searching ? "  没有匹配的设置项" : "  当前分类下没有设置项"));
              while (bodyLines.length < bodyH) bodyLines.push("");
            } else {
              // Compute native labelWidth (capped at 30)
              let maxLblW = 0;
              for (const r of flat) {
                if (!r.heading) {
                  const badge = isTranslated(r.item) ? "" : "[新] ";
                  maxLblW = Math.max(maxLblW, displayWidth(`${badge}${getZhLabel(r.item)}`));
                }
              }
              const labelWidth = Math.min(30, maxLblW);

              // Exact native Z() two-column split threshold: !searching && !onlyModified && groups >= 2 && rightW >= 60
              let maxGrpW = 0;
              for (const g of groups) maxGrpW = Math.max(maxGrpW, displayWidth(g.title));
              const sidebarW = Math.min(22, maxGrpW) + 4;
              const rightPaneW = innerW - sidebarW - 2;
              const useSidebar = !searching && !onlyModified && groups.length >= 2 && rightPaneW >= 60;

              const visH = Math.min(listH, flat.length);
              const scrollStart = Math.max(0, Math.min(selRowIdx - Math.floor(visH / 2), Math.max(0, flat.length - visH)));

              if (useSidebar) {
                const activeGrp = groups[activeGrpIdx];
                const cur = th.fg("accent", `${th.navCursor()} `);
                const sbScroll = Math.max(0, Math.min(activeGrpIdx - Math.floor(listH / 2), Math.max(0, groups.length - listH)));
                const sbLines: string[] = [];
                for (let r = 0; r < listH; r++) {
                  const gi = sbScroll + r;
                  if (gi >= groups.length) {
                    sbLines.push(" ".repeat(sidebarW));
                    continue;
                  }
                  const g = groups[gi];
                  const isAct = gi === activeGrpIdx;
                  const ptr = sectionFocus && isAct ? cur : "  ";
                  const title = truncatePlain(g.title, sidebarW - 4, "");
                  const styled = isAct ? th.fg("accent", th.strong(title)) : th.fg("muted", title);
                  sbLines.push(padRight(ptr + styled, sidebarW));
                }

                const hasScroll = flat.length > listH;
                const rowW = Math.max(0, rightPaneW - (hasScroll ? 1 : 0));
                const rawRight: string[] = [];
                for (let r = 0; r < visH; r++) {
                  const fi = scrollStart + r;
                  const row = flat[fi];
                  const dimmed = Boolean(activeGrp && (fi < activeGrp.headingRow || fi > activeGrp.lastRow));
                  rawRight.push(
                    paintSettingRow(row, {
                      selected: fi === selRowIdx && !sectionFocus,
                      labelWidth,
                      width: rowW,
                      dimmed,
                      headingCursor: false,
                    }),
                  );
                }
                const rightWithScroll = addScrollbar(rawRight, flat.length, scrollStart, rightPaneW, listH, "dim");
                const sep = th.fg("dim", "│ ");
                for (let r = 0; r < listH; r++) {
                  bodyLines.push(clipStyled((sbLines[r] ?? " ".repeat(sidebarW)) + sep + (rightWithScroll[r] ?? ""), innerW));
                }
              } else {
                const hasScroll = flat.length > listH;
                const rowW = Math.max(0, innerW - (hasScroll ? 1 : 0));
                const activeGrp = groups[activeGrpIdx];
                const headingCursorIdx = sectionFocus && activeGrp ? activeGrp.headingRow : -1;
                const rawRows: string[] = [];
                for (let r = 0; r < visH; r++) {
                  const fi = scrollStart + r;
                  const row = flat[fi];
                  rawRows.push(
                    paintSettingRow(row, {
                      selected: fi === selRowIdx && !sectionFocus,
                      labelWidth,
                      width: rowW,
                      dimmed: false,
                      headingCursor: fi === headingCursorIdx,
                    }),
                  );
                }
                bodyLines.push(...addScrollbar(rawRows, flat.length, scrollStart, innerW, listH, "dim"));
              }

              // Exact native eft(): 1 blank line + 3 fixed description lines inside the box
              bodyLines.push("");
              const footerDesc: string[] = [];
              if (selItem) {
                const descWrap = wrapPlain(getZhDesc(selItem), innerW - 4, 2);
                for (const dl of descWrap) footerDesc.push(th.fg("dim", `  ${dl}`));
                const metaLine = truncatePlain(
                  `${selItem.label}  ·  ${selItem.id}  ·  默认: ${parseDefaultDisplay(selItem)}`,
                  innerW - 4,
                );
                footerDesc.push(th.fg("dim", `  ${metaLine}`));
              }
              while (footerDesc.length < 3) footerDesc.push("");
              bodyLines.push(...footerDesc.slice(0, 3));
            }

            // Assemble exact H rows (never overflows terminal height!)
            const out: string[] = [];
            out.push(paintTopBorder(W, boxTitle));
            for (const tr of tabRows) out.push(paintBoxRow(tr, W));
            out.push(paintRuleBorder(W, th.box.teeRight, th.box.teeLeft));

            if (searching) {
              const countStr = `${selectable.length} 项匹配`;
              const prefix = ` ${th.fg("accent", th.searchIcon())} `;
              const maxQ = Math.max(4, innerW - displayWidth(prefix) - displayWidth(countStr) - 3);
              const shownQ = truncatePlain(searchQuery, maxQ, "");
              const leftPart = `${prefix}${th.strong(shownQ)}\x1b[7m \x1b[27m`;
              const rightPart = th.fg(selectable.length > 0 ? "dim" : "warning", countStr);
              const gap = Math.max(1, innerW - displayWidth(leftPart) - displayWidth(rightPart) - 1);
              out.push(paintBoxRow(leftPart + " ".repeat(gap) + rightPart, W));
            }

            for (let r = 0; r < bodyH; r++) {
              out.push(paintBoxRow(bodyLines[r] ?? "", W));
            }

            out.push(paintRuleBorder(W, th.box.teeRight, th.box.teeLeft));

            // Bottom Hint Bar (exact native sn() + optional right-side toast)
            let hintText: string;
            if (subMode === "pick") {
              hintText = "Enter 确认 · ↑/↓ 选择 · 直接输入筛选 · Esc 返回";
            } else if (subMode === "edit") {
              hintText = "Enter 保存 · 留空回车恢复默认 · Esc 取消";
            } else if (searching) {
              hintText = "Enter 修改 · Tab 跳页 · Esc 退出搜索";
            } else if (sectionFocus) {
              hintText = "↑/↓ 切换分组 · Tab/Enter 回到设置 · ←/→ 切标签 · Esc 关闭";
            } else {
              const tabPart = groups.length >= 2 ? "Tab 切分组 · ←/→ 切标签" : "←/→ 切标签";
              hintText = `Enter/Space 修改 · ${tabPart} · 直接打字搜索 · Esc 关闭`;
            }

            if (toastMsg) {
              const tClip = truncatePlain(toastMsg, Math.floor(innerW * 0.45));
              const hClip = truncatePlain(hintText, Math.max(10, innerW - displayWidth(tClip) - 2));
              const gap = Math.max(1, innerW - displayWidth(hClip) - displayWidth(tClip));
              out.push(paintBoxRow(th.fg("dim", hClip) + " ".repeat(gap) + th.fg("accent", tClip), W));
            } else {
              out.push(paintBoxRow(th.fg("dim", hintText), W));
            }

            out.push(paintRuleBorder(W, th.box.bottomLeft, th.box.bottomRight));
            return out.slice(0, H);
          },

          handleInput(data: string): void {
            const key = decodeTerminalKey(data, kb);
            if (key.kind === "ignore") return;

            // Ctrl+C ALWAYS exits immediately, in ANY mode!
            if (key.kind === "ctrl+c") {
              done(undefined);
              return;
            }

            const { flat, groups, selectable } = buildModel();
            const selRowIdx = resolveSelectedRowIdx(flat, selectable);
            const selRow = selRowIdx >= 0 ? flat[selRowIdx] : null;
            const selItem = selRow && !selRow.heading ? selRow.item : null;

            // 1. Option Picker Sub-mode
            if (subMode === "pick") {
              const opts = getFilteredPickOptions();
              if (key.kind === "escape") {
                if (pickFilter) {
                  pickFilter = "";
                  pickIdx = 0;
                } else {
                  subMode = "none";
                }
              } else if (key.kind === "up") {
                if (opts.length > 0) pickIdx = (pickIdx - 1 + opts.length) % opts.length;
              } else if (key.kind === "down") {
                if (opts.length > 0) pickIdx = (pickIdx + 1) % opts.length;
              } else if (key.kind === "enter") {
                if (selItem && opts[pickIdx]) {
                  const raw = opts[pickIdx].value;
                  const coerced = selItem.type === "number" && /^-?\d+(?:\.\d+)?$/.test(raw) ? Number(raw) : raw;
                  commitValue(selItem, coerced, raw);
                }
                subMode = "none";
              } else if (key.kind === "backspace") {
                pickFilter = Array.from(pickFilter).slice(0, -1).join("");
                pickIdx = 0;
              } else if (key.kind === "text") {
                pickFilter += key.text;
                pickIdx = 0;
              }
              tui.requestRender();
              return;
            }

            // 2. Inline Text / Number Editor Sub-mode
            if (subMode === "edit") {
              if (key.kind === "escape") {
                subMode = "none";
              } else if (key.kind === "enter") {
                if (selItem) {
                  const trimmed = editBuffer.trim();
                  if (trimmed === "") {
                    resetItem(selItem);
                  } else if (selItem.type === "number") {
                    const num = Number(trimmed);
                    if (Number.isNaN(num)) {
                      toastMsg = "✗ 请输入有效数字";
                      tui.requestRender();
                      return;
                    }
                    commitValue(selItem, num, String(num));
                  } else {
                    commitValue(selItem, trimmed, trimmed);
                  }
                }
                subMode = "none";
              } else if (key.kind === "backspace") {
                editBuffer = Array.from(editBuffer).slice(0, -1).join("");
              } else if (key.kind === "ctrl+u") {
                editBuffer = "";
              } else if (key.kind === "space") {
                editBuffer += " ";
              } else if (key.kind === "text") {
                editBuffer += key.text;
              }
              tui.requestRender();
              return;
            }

            // 3. Main Browse & Live-Search Mode
            const searching = searchQuery.trim().length > 0;

            if (key.kind === "escape") {
              if (searching) {
                searchQuery = "";
                selectedId = null;
                sectionFocus = false;
                tui.requestRender();
                return;
              }
              if (sectionFocus) {
                sectionFocus = false;
                tui.requestRender();
                return;
              }
              done(undefined);
              return;
            }

            if (key.kind === "ctrl+f") {
              onlyModified = !onlyModified;
              selectedId = null;
              sectionFocus = false;
              toastMsg = onlyModified ? "已筛选仅显示已修改项" : "已恢复显示全部设置";
              tui.requestRender();
              return;
            }

            if (key.kind === "delete") {
              if (selItem) resetItem(selItem);
              return;
            }

            if (key.kind === "ctrl+u") {
              if (searching) {
                searchQuery = "";
                selectedId = null;
              } else {
                const refreshed = loadCatalog(dict, true);
                if (refreshed.items.length > 0) {
                  catalog = refreshed.items;
                  catalogSource = refreshed.source;
                  cfg = readConfigObject();
                  toastMsg = `✓ 已重扫官方设置 (${catalog.length} 项 · ${catalogSource})`;
                }
              }
              tui.requestRender();
              return;
            }

            // Tab: in browse mode toggles sidebar sectionFocus (exact native!), in search mode jumps across matched pages
            if (key.kind === "tab" || key.kind === "shift+tab") {
              if (searching || onlyModified) {
                if (groups.length > 1) {
                  const curG = findActiveGroupIdx(groups, selRowIdx);
                  const dir = key.kind === "tab" ? 1 : -1;
                  const nextG = (curG + dir + groups.length) % groups.length;
                  const firstRow = flat[groups[nextG].firstRow];
                  if (firstRow && !firstRow.heading) selectedId = firstRow.item.id;
                }
              } else if (groups.length >= 2) {
                sectionFocus = !sectionFocus;
              } else {
                const dir = key.kind === "tab" ? 1 : -1;
                pageIdx = (pageIdx + dir + pages.length) % pages.length;
                selectedId = null;
                sectionFocus = false;
              }
              tui.requestRender();
              return;
            }

            // Left / Right switch top pages (identical to native!)
            if (key.kind === "left" || key.kind === "right") {
              if (!searching && !onlyModified) {
                const dir = key.kind === "right" ? 1 : -1;
                pageIdx = (pageIdx + dir + pages.length) % pages.length;
                selectedId = null;
                sectionFocus = false;
                tui.requestRender();
              }
              return;
            }

            // Up / Down / PageUp / PageDown
            if (key.kind === "up" || key.kind === "down" || key.kind === "pageUp" || key.kind === "pageDown") {
              if (sectionFocus && groups.length > 0) {
                const curG = findActiveGroupIdx(groups, selRowIdx);
                const step = key.kind === "up" || key.kind === "pageUp" ? -1 : 1;
                const nextG = (curG + step + groups.length) % groups.length;
                const firstRow = flat[groups[nextG].firstRow];
                if (firstRow && !firstRow.heading) selectedId = firstRow.item.id;
              } else if (selectable.length > 0) {
                const curPos = Math.max(0, selectable.indexOf(selRowIdx));
                const jump = key.kind === "pageUp" ? -10 : key.kind === "pageDown" ? 10 : key.kind === "up" ? -1 : 1;
                const nextPos = Math.max(0, Math.min(selectable.length - 1, curPos + jump));
                const targetRow = flat[selectable[nextPos]];
                if (targetRow && !targetRow.heading) selectedId = targetRow.item.id;
              }
              tui.requestRender();
              return;
            }

            // Enter / Space
            if (key.kind === "enter" || key.kind === "space") {
              if (sectionFocus) {
                sectionFocus = false;
                tui.requestRender();
                return;
              }
              if (key.kind === "space" && searching) {
                searchQuery += " ";
                selectedId = null;
                tui.requestRender();
                return;
              }
              if (selItem) openEditorForItem(selItem);
              return;
            }

            // Backspace deletes from live search query
            if (key.kind === "backspace") {
              if (searching) {
                searchQuery = Array.from(searchQuery).slice(0, -1).join("");
                selectedId = null;
                tui.requestRender();
              }
              return;
            }

            // Typing ANY printable character immediately searches globally (exact native /settings UX!)
            if (key.kind === "text") {
              sectionFocus = false;
              searchQuery += key.text;
              selectedId = null;
              tui.requestRender();
              return;
            }
          },
        };
      },
      { overlay: true, fullscreen: true },
    );
  };

  pi.registerCommand("settings-zh", {
    description: "打开 OMP 中文设置中心（1:1 复刻原生分栏布局、图标与交互，双向实时同步）",
    handler: async (args, ctx) => {
      await openSettingsZh(ctx, args ?? "");
    },
  });

  pi.registerCommand("sz", {
    description: "打开 OMP 中文设置中心（/settings-zh 简写）",
    handler: async (args, ctx) => {
      await openSettingsZh(ctx, args ?? "");
    },
  });
}
