// A generated copy of packages/create-chartnaut-app/src/scaffold.ts (scripts/bundle-templates.mjs --cli). Do not edit: change the original.
/**
 * The files a new Chartnaut app project gets, shared by `npm create @chartnaut/app` and the CLI's
 * `chartnaut init --project` (scripts/bundle-templates.mjs copies this file and the templates into the
 * CLI, which is a separate repository shipped as a standalone binary; a test there fails when the
 * copies drift). Plain Node (fs, path), no dependencies.
 *
 * Every write is additive: a template never overwrites a file that exists, `.env.local` keeps every
 * line it doesn't own, AGENTS.md / CLAUDE.md change only inside their marked block, and the skill
 * is replaced only while it still carries the line saying it was written for you.
 */
import fs from "node:fs";
import path from "node:path";
import { AGENT_GUIDE, SDK_SKILL, TEMPLATES, type TemplateName } from "./templates.generated.js";

export { TEMPLATES, type TemplateName };

export const TEMPLATE_NAMES = Object.keys(TEMPLATES) as TemplateName[];
export const DEFAULT_TEMPLATE: TemplateName = "next";

/** The dev server each template runs on (its page's port: what the terminal is opened from). */
export const DEFAULT_PORTS: Record<TemplateName, number> = { next: 3000, "vite-express": 5173 };

export const ENV_FILE = ".env.local";
/** The secret key, where @chartnaut/node reads it. */
export const ENV_KEY = "CHARTNAUT_SECRET_KEY";
/** The project's slug, for `chartnaut project check` / `project key` without arguments. */
export const ENV_APP = "CHARTNAUT_APP";

export const APP_GUIDE_BEGIN = "<!-- chartnaut-app:begin (maintained by `chartnaut init --project`; edits inside this block are replaced on the next run) -->";
/** The begin line written before projects were called projects: still found, and rewritten. */
const LEGACY_APP_GUIDE_BEGIN = "<!-- chartnaut-app:begin (maintained by `chartnaut init --app`; edits inside this block are replaced on the next run) -->";
export const APP_GUIDE_END = "<!-- chartnaut-app:end -->";
export const SKILL_PATH = path.join(".claude", "skills", "chartnaut-sdk", "SKILL.md");
/** While the skill still has this line, a later run may replace it. */
const SKILL_MARK = "Written by chartnaut init --project / @chartnaut/create-app.";
/** The mark on skills written before projects were called projects: still ours to replace. */
const LEGACY_SKILL_MARK = "Written by chartnaut init --app / @chartnaut/create-app.";

export interface FileAction {
    file: string;
    action: string;
}

export interface TemplateVars {
    /** npm package name. */
    name: string;
    /** The app's display name. */
    title: string;
    /** The app's slug. */
    app: string;
    /** The page's dev port. */
    port: number;
}

/** `{{name}}` → vars.name. Unknown placeholders are left as they are. */
export function fill(text: string, vars: Partial<TemplateVars>): string {
    return text.replace(/\{\{(\w+)\}\}/g, (m, k: string) => {
        const v = (vars as Record<string, unknown>)[k];
        return v === undefined ? m : String(v);
    });
}

/** A folder name as an npm package name: "My App!" → "my-app". */
export function packageName(dirOrName: string): string {
    const base = path.basename(path.resolve(dirOrName));
    const n = base
        .toLowerCase()
        .replace(/[^a-z0-9._-]+/g, "-")
        .replace(/^[._-]+|[-]+$/g, "")
        .slice(0, 214);
    return n || "chartnaut-app";
}

/** "my-app" → "My App": a starting name for an app made from a folder. */
export function titleFromFolder(dir: string): string {
    const words = path
        .basename(path.resolve(dir))
        .replace(/[-_.]+/g, " ")
        .trim()
        .split(/\s+/)
        .filter(Boolean);
    const t = words.map((w) => w[0]!.toUpperCase() + w.slice(1)).join(" ");
    return t.length >= 2 ? t.slice(0, 60) : "My Chartnaut App";
}

/** Files that don't stop a folder counting as empty: what init itself writes, and editor and VCS litter. */
const IGNORED_FOR_EMPTY = new Set([".git", ".gitignore", ".DS_Store", ENV_FILE, "chartnaut.json", "AGENTS.md", "CLAUDE.md", ".claude", ".vscode", ".idea", "LICENSE", "README.md"]);

/** Whether dir has nothing a template could collide with (missing counts as empty). */
export function isEmptyForTemplate(dir: string): boolean {
    if (!fs.existsSync(dir)) return true;
    return fs.readdirSync(dir).every((f) => IGNORED_FOR_EMPTY.has(f));
}

/** `_gitignore` in a template is `.gitignore` in the project (npm drops dotfiles from packages). */
function targetPath(rel: string): string {
    return rel === "_gitignore" ? ".gitignore" : rel;
}

/** Copies a template into dir, filling placeholders. Files that exist are kept, never overwritten. */
export function scaffold(dir: string, template: TemplateName, vars: TemplateVars): FileAction[] {
    const files = TEMPLATES[template]?.files;
    if (!files) throw new Error(`unknown template ${template}: one of ${TEMPLATE_NAMES.join(", ")}`);
    const out: FileAction[] = [];
    for (const [rel, text] of Object.entries(files)) {
        const target = targetPath(rel);
        const full = path.join(dir, target);
        if (fs.existsSync(full)) {
            out.push({ file: target, action: "kept (already there)" });
            continue;
        }
        fs.mkdirSync(path.dirname(full), { recursive: true });
        fs.writeFileSync(full, fill(text, vars));
        out.push({ file: target, action: "created" });
    }
    return out;
}

/** The variables in a dotenv file (`KEY=value`, `export KEY=value`, quotes removed). */
export function readEnvFile(file: string): Record<string, string> {
    const out: Record<string, string> = {};
    if (!fs.existsSync(file)) return out;
    for (const line of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
        const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
        if (!m) continue;
        out[m[1]!] = m[2]!.trim().replace(/^(['"])(.*)\1$/, "$2");
    }
    return out;
}

/**
 * Sets values in dir/.env.local: a line for one of them is replaced where it is, missing ones are
 * appended, every other line is kept. The file is readable by its owner only. The values are never
 * returned or printed.
 */
export function writeEnvLocal(dir: string, values: Record<string, string>): FileAction {
    const file = path.join(dir, ENV_FILE);
    const existed = fs.existsSync(file);
    const lines = existed ? fs.readFileSync(file, "utf8").split(/\r?\n/) : [];
    if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
    const left = new Map(Object.entries(values));
    const next = lines.map((line) => {
        const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(line);
        if (!m || !left.has(m[1]!)) return line;
        const v = left.get(m[1]!)!;
        left.delete(m[1]!);
        return `${m[1]}=${v}`;
    });
    if (left.size > 0 && !existed) next.push("# Chartnaut (server only: never commit this file or send it to the browser)");
    for (const [k, v] of left) next.push(`${k}=${v}`);
    const text = next.join("\n") + "\n";
    if (existed && text === fs.readFileSync(file, "utf8")) return { file: ENV_FILE, action: "unchanged" };
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(file, text, { mode: 0o600 });
    try {
        fs.chmodSync(file, 0o600);
    } catch {
        // Windows: modes don't apply.
    }
    return { file: ENV_FILE, action: existed ? `updated ${Object.keys(values).join(", ")}` : `created with ${Object.keys(values).join(", ")}` };
}

/** Lines of a .gitignore that already keep .env.local out of git. */
const ENV_IGNORES = new Set([".env.local", "/.env.local", ".env*", "/.env*", ".env*.local", "/.env*.local", ".env.*", "*.local", ".env.local*"]);

/** Adds `.env.local` to dir/.gitignore unless a line there already covers it. */
export function ensureGitignore(dir: string): FileAction {
    const file = path.join(dir, ".gitignore");
    const current = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null;
    if (current !== null && current.split(/\r?\n/).some((l) => ENV_IGNORES.has(l.trim()))) return { file: ".gitignore", action: "already ignores .env.local" };
    const add = "# Chartnaut key (and other local secrets)\n.env*.local\n";
    if (current === null) {
        fs.writeFileSync(file, add);
        return { file: ".gitignore", action: "created (ignores .env.local)" };
    }
    const sep = current.length === 0 || current.endsWith("\n") ? "" : "\n";
    fs.writeFileSync(file, current + sep + (current.trim() ? "\n" : "") + add);
    return { file: ".gitignore", action: "added .env*.local" };
}

/** Puts body between begin and end in file: replaced in place when the block is there, else appended. */
export function upsertBlock(dir: string, rel: string, begin: string, end: string, body: string): FileAction {
    const file = path.join(dir, rel);
    const block = `${begin}\n${body.trimEnd()}\n${end}\n`;
    if (!fs.existsSync(file)) {
        fs.writeFileSync(file, block);
        return { file: rel, action: "created" };
    }
    const current = fs.readFileSync(file, "utf8");
    const b = current.indexOf(begin);
    const e = b >= 0 ? current.indexOf(end, b) : -1;
    if (b >= 0 && e >= 0) {
        const next = current.slice(0, b) + block + current.slice(e + end.length).replace(/^\n/, "");
        if (next === current) return { file: rel, action: "unchanged" };
        fs.writeFileSync(file, next);
        return { file: rel, action: "refreshed the Chartnaut app section (the rest is untouched)" };
    }
    const sep = current.length === 0 ? "" : current.endsWith("\n\n") ? "" : current.endsWith("\n") ? "\n" : "\n\n";
    fs.writeFileSync(file, current + sep + block);
    return { file: rel, action: "added the Chartnaut app section at the end (your content is untouched)" };
}

/** AGENTS.md and CLAUDE.md (the same guide, in a marked block) and the SDK skill for coding agents. */
export function writeAgentFiles(dir: string, vars: Pick<TemplateVars, "app" | "title">): FileAction[] {
    const guide = fill(AGENT_GUIDE, vars);
    const out = ["AGENTS.md", "CLAUDE.md"].map((f) => {
        const file = path.join(dir, f);
        if (fs.existsSync(file)) {
            const current = fs.readFileSync(file, "utf8");
            if (current.includes(LEGACY_APP_GUIDE_BEGIN)) fs.writeFileSync(file, current.replace(LEGACY_APP_GUIDE_BEGIN, APP_GUIDE_BEGIN));
        }
        return upsertBlock(dir, f, APP_GUIDE_BEGIN, APP_GUIDE_END, guide);
    });
    const skill = path.join(dir, SKILL_PATH);
    const text = fill(SDK_SKILL, vars);
    const rel = SKILL_PATH.split(path.sep).join("/");
    if (fs.existsSync(skill)) {
        const current = fs.readFileSync(skill, "utf8");
        if (!current.includes(SKILL_MARK) && !current.includes(LEGACY_SKILL_MARK)) out.push({ file: rel, action: "kept (you edited it)" });
        else if (current === text) out.push({ file: rel, action: "unchanged" });
        else {
            fs.writeFileSync(skill, text);
            out.push({ file: rel, action: "refreshed" });
        }
    } else {
        fs.mkdirSync(path.dirname(skill), { recursive: true });
        fs.writeFileSync(skill, text);
        out.push({ file: rel, action: "created" });
    }
    return out;
}

/** One step of an app's quickstart (GET /v1/apps/{slug}/quickstart). */
export interface QuickstartStep {
    key: string;
    label: string;
    done: boolean;
    at?: string;
    hint?: string;
}

export interface Quickstart {
    test: QuickstartStep[];
    live: QuickstartStep[];
    command?: string;
    env_key?: string;
}

/** The checklist as plain lines (no colour, so agents can read it too). */
export function checklistLines(q: Quickstart): string[] {
    const step = (s: QuickstartStep) => `  ${s.done ? "done " : "to do"}  ${s.label}${!s.done && s.hint ? `: ${s.hint}` : ""}`;
    const out = ["Test", ...(q.test ?? []).map(step)];
    if ((q.live ?? []).length > 0) out.push("Live (on the Developers page)", ...q.live.map(step));
    return out;
}
