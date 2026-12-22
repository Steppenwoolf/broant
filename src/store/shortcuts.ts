// Shortcuts: saved prompts the user starts with `/`. Each is stored as the text of an Agent Skills file (`SKILL.md`):
// YAML front matter with `name` and `description`, the Nanobrowser fields under `metadata.nanobrowser`, then the
// prompt. Only this module writes the files, so the parser reads the subset it writes: scalars, nested maps by
// indentation, and quoted strings.
import { db } from './db';
import { newId } from './conversations';
import type { ModelRef, PermissionMode, StoredShortcut } from './types';

export type RecipeStep =
  | { type: 'extract'; source: 'read' | 'snapshot' | 'selection'; maxChars?: number; saveAs: string }
  | {
      type: 'llm';
      prompt: string;
      system?: string;
      tools?: 'none' | 'compact';
      maxOutputTokens?: number;
      saveAs: string;
    }
  | { type: 'act'; action: 'copy_result' | 'save_file' | 'fill_focused'; fromVar: string; filename?: string }
  | { type: 'mcp_notify'; event: string; fromVar: string };

export interface LocatorSpec {
  role?: string;
  /** Case-insensitive regex pattern matched against accessible name / aria-label / placeholder / text. */
  name?: string;
  /** Exact attribute matches (e.g. { "contenteditable": "true" }). */
  attr?: Record<string, string>;
  /** Last-resort CSS selector fallback. */
  css?: string;
}

/** Basic ReDoS guard: reject nested quantifiers and overly long patterns. */
const UNSAFE_REGEX_RE = /(\*|\+|\{[^}]+\})\s*\)(\*|\+|\{)/;

function isValidLocatorSpec(spec: unknown): spec is LocatorSpec {
  if (!spec || typeof spec !== 'object' || Array.isArray(spec)) return false;
  const s = spec as Record<string, unknown>;
  if (s.role !== undefined && (typeof s.role !== 'string' || s.role.length > 64)) return false;
  if (s.name !== undefined) {
    if (typeof s.name !== 'string' || s.name.length > 120 || UNSAFE_REGEX_RE.test(s.name)) return false;
  }
  if (s.css !== undefined && (typeof s.css !== 'string' || s.css.length > 240)) return false;
  if (s.attr !== undefined) {
    if (!s.attr || typeof s.attr !== 'object' || Array.isArray(s.attr)) return false;
    for (const [k, v] of Object.entries(s.attr as Record<string, unknown>)) {
      if (typeof k !== 'string' || typeof v !== 'string' || k.length > 64 || v.length > 120) return false;
    }
  }
  return Boolean(s.role || s.name || s.attr || s.css);
}

function sanitizeWaitPolicy(raw: unknown): WaitPolicy | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const p = raw as Record<string, unknown>;
  const clampNum = (v: unknown, min: number, max: number): number | undefined =>
    typeof v === 'number' && Number.isFinite(v) ? Math.min(max, Math.max(min, v)) : undefined;
  return {
    ...(clampNum(p.pollMs, 5_000, 30_000) !== undefined ? { pollMs: clampNum(p.pollMs, 5_000, 30_000) } : {}),
    ...(clampNum(p.stabilityMs, 5_000, 120_000) !== undefined
      ? { stabilityMs: clampNum(p.stabilityMs, 5_000, 120_000) }
      : {}),
    ...(clampNum(p.maxWaitMs, 5_000, 420_000) !== undefined
      ? { maxWaitMs: clampNum(p.maxWaitMs, 5_000, 420_000) }
      : {}),
    ...(clampNum(p.minInitialGraceMs, 0, 30_000) !== undefined
      ? { minInitialGraceMs: clampNum(p.minInitialGraceMs, 0, 30_000) }
      : {}),
    ...(typeof p.requireNotBusy === 'boolean' ? { requireNotBusy: p.requireNotBusy } : {}),
    ...(typeof p.sentinelOptional === 'boolean' ? { sentinelOptional: p.sentinelOptional } : {}),
  };
}

export interface WaitPolicy {
  pollMs?: number;
  stabilityMs?: number;
  maxWaitMs?: number;
  minInitialGraceMs?: number;
  requireNotBusy?: boolean;
  sentinelOptional?: boolean;
}

export interface Shortcut {
  /** Lowercase letters, digits and hyphens, as Agent Skills names are; the launcher shows `/name`. */
  name: string;
  description: string;
  /** The prompt, sent as the user's message. */
  text: string;
  startUrl?: string;
  mode?: PermissionMode;
  model?: ModelRef;
  kind?: 'prompt' | 'recipe';
  zeroTool?: boolean;
  steps?: RecipeStep[];
  /** Optional hostnames/domains this skill matches (e.g. ["google.com", "claude.ai"]). */
  domains?: string[];
  /** Semantic locator fallbacks (ARIA/role first, attr second, CSS fallback last). */
  locators?: Record<string, LocatorSpec[]>;
  /** Declarative pause-safe wait policy used by browser_run_shortcut / wait_idle. */
  waitPolicy?: WaitPolicy;
}

export const BUILTIN_RECIPES: Shortcut[] = [
  {
    name: 'summarize-fast',
    description: 'Fast 0-tool summary of the current page',
    text: 'Summarize the key points of this page concisely.',
    kind: 'recipe',
    zeroTool: true,
    steps: [
      { type: 'extract', source: 'read', maxChars: 16_000, saveAs: 'page' },
      {
        type: 'llm',
        tools: 'none',
        prompt: 'Summarize the key points and main facts from {{page.url}} ({{page.title}}):\n\n{{page}}',
        saveAs: 'summary',
      },
    ],
  },
  {
    name: 'extract-table',
    description: 'Extract structured data from the page as Markdown',
    text: 'Extract key structured data or tables from this page.',
    kind: 'recipe',
    zeroTool: true,
    steps: [
      { type: 'extract', source: 'read', maxChars: 20_000, saveAs: 'page' },
      {
        type: 'llm',
        tools: 'none',
        prompt: 'Extract structured entities, prices, or tables from {{page.url}} as clean Markdown:\n\n{{page}}',
        saveAs: 'table',
      },
    ],
  },
  {
    name: 'draft-reply',
    description: 'Draft a concise reply to selected text or page content',
    text: 'Draft a clear, concise reply based on the selected text.',
    kind: 'recipe',
    zeroTool: true,
    steps: [
      { type: 'extract', source: 'selection', maxChars: 8_000, saveAs: 'ctx' },
      {
        type: 'llm',
        tools: 'none',
        prompt: 'Draft a clear, polite, concise reply to the following context from {{page.url}}:\n\n{{ctx}}',
        saveAs: 'draft',
      },
    ],
  },
];

const VAR_NAME = /^[a-zA-Z0-9_]{1,32}$/;
const MAX_RECIPE_STEPS = 10;

export function isValidRecipeSteps(steps: unknown): steps is RecipeStep[] {
  if (!Array.isArray(steps) || steps.length === 0 || steps.length > MAX_RECIPE_STEPS) return false;
  return steps.every(step => {
    if (!step || typeof step !== 'object') return false;
    const s = step as Record<string, unknown>;
    if (s.type === 'extract') {
      return (
        (s.source === 'read' || s.source === 'snapshot' || s.source === 'selection') &&
        typeof s.saveAs === 'string' &&
        VAR_NAME.test(s.saveAs)
      );
    }
    if (s.type === 'llm') {
      return typeof s.prompt === 'string' && s.prompt.trim().length > 0 && typeof s.saveAs === 'string' && VAR_NAME.test(s.saveAs);
    }
    if (s.type === 'act') {
      return (
        (s.action === 'copy_result' || s.action === 'save_file' || s.action === 'fill_focused') &&
        typeof s.fromVar === 'string' &&
        VAR_NAME.test(s.fromVar)
      );
    }
    if (s.type === 'mcp_notify') {
      return typeof s.event === 'string' && s.event.trim().length > 0 && typeof s.fromVar === 'string' && VAR_NAME.test(s.fromVar);
    }
    return false;
  });
}

export const NAME_MAX = 64;
export const DESCRIPTION_MAX = 1024;
const NAME = /^[a-z0-9]+(-[a-z0-9]+)*$/;

/** Why a shortcut cannot be saved, or null. Messages are i18n keys for the editor. */
export function checkShortcut(
  s: Shortcut,
  others: Array<{ name: string }> = [],
): 'shortcut.error.name' | 'shortcut.error.taken' | 'shortcut.error.text' | 'shortcut.error.url' | null {
  if (!NAME.test(s.name) || s.name.length > NAME_MAX) return 'shortcut.error.name';
  if (s.name === 'new' || s.name === 'compact' || others.some(o => o.name === s.name)) return 'shortcut.error.taken';
  if (!s.text.trim()) return 'shortcut.error.text';
  if (s.startUrl && !isStartUrl(s.startUrl)) return 'shortcut.error.url';
  if (s.kind === 'recipe' && s.steps && !isValidRecipeSteps(s.steps)) return 'shortcut.error.text';
  return null;
}

/** A start URL is a web address: nothing the browser would run or open locally. */
export function isStartUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

function scalar(value: string): string {
  // Plain when YAML reads it back as the same string, quoted (JSON is valid YAML) otherwise.
  return /^[A-Za-z0-9][\w ./:?=&%+~,@()-]*$/.test(value) && !/: |\s$|^(true|false|null|yes|no|~)$/i.test(value)
    ? value
    : JSON.stringify(value);
}

/** The `SKILL.md` text of a shortcut. */
export function toSkillMd(s: Shortcut): string {
  const lines = [
    '---',
    `name: ${s.name}`,
    `description: ${scalar(s.description.replace(/\s+/g, ' ').trim())}`,
    'disable-model-invocation: true',
    'user-invocable: true',
  ];
  const meta: string[] = [];
  if (s.startUrl) meta.push(`    start-url: ${scalar(s.startUrl)}`);
  if (s.mode) meta.push(`    mode: ${s.mode}`);
  if (s.model) meta.push(`    provider: ${scalar(s.model.providerId)}`, `    model: ${scalar(s.model.model)}`);
  if (s.kind) meta.push(`    kind: ${s.kind}`);
  if (s.zeroTool) meta.push(`    zero-tool: true`);
  if (s.steps?.length) meta.push(`    steps-json: ${scalar(JSON.stringify(s.steps))}`);
  if (s.domains?.length) meta.push(`    domains-json: ${scalar(JSON.stringify(s.domains))}`);
  if (s.locators && Object.keys(s.locators).length) meta.push(`    locators-json: ${scalar(JSON.stringify(s.locators))}`);
  if (s.waitPolicy && Object.keys(s.waitPolicy).length) meta.push(`    wait-policy-json: ${scalar(JSON.stringify(s.waitPolicy))}`);
  if (meta.length) lines.push('metadata:', '  nanobrowser:', ...meta);
  lines.push('---', s.text.replace(/\s+$/, ''), '');
  return lines.join('\n');
}

type Yaml = { [key: string]: string | Yaml };

function unquote(raw: string): string {
  const value = raw.trim();
  if (value.startsWith('"')) {
    try {
      return JSON.parse(value) as string;
    } catch {
      return value.slice(1, -1);
    }
  }
  if (value.startsWith("'") && value.endsWith("'")) return value.slice(1, -1).replace(/''/g, "'");
  return value.replace(/\s+#.*$/, '');
}

function parseYaml(lines: string[]): Yaml {
  const root: Yaml = {};
  const stack: Array<{ indent: number; map: Yaml }> = [{ indent: -1, map: root }];
  for (const line of lines) {
    if (!line.trim() || line.trim().startsWith('#')) continue;
    const indent = line.length - line.trimStart().length;
    const match = /^([\w-]+):(.*)$/.exec(line.trim());
    if (!match) continue;
    while (stack.length > 1 && stack.at(-1)!.indent >= indent) stack.pop();
    const parent = stack.at(-1)!.map;
    const [, key, rest] = match;
    if (rest.trim() === '' || rest.trim().startsWith('#')) {
      const child: Yaml = {};
      parent[key] = child;
      stack.push({ indent, map: child });
    } else {
      parent[key] = unquote(rest);
    }
  }
  return root;
}

const str = (v: string | Yaml | undefined): string | undefined => (typeof v === 'string' ? v : undefined);

/** A shortcut from its `SKILL.md` text, or null when the text is not one. */
export function parseSkillMd(text: string): Shortcut | null {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(text);
  if (!match) return null;
  const yaml = parseYaml(match[1].split(/\r?\n/));
  const name = str(yaml.name);
  if (!name) return null;
  const meta = typeof yaml.metadata === 'object' ? yaml.metadata.nanobrowser : undefined;
  const nb = typeof meta === 'object' ? meta : {};
  const mode = str(nb.mode);
  const provider = str(nb.provider);
  const model = str(nb.model);
  const startUrl = str(nb['start-url']);
  const kind = str(nb.kind);
  const zeroTool = str(nb['zero-tool']) === 'true';
  let steps: RecipeStep[] | undefined;
  const stepsRaw = str(nb['steps-json']);
  if (stepsRaw) {
    try {
      const parsedSteps = JSON.parse(stepsRaw);
      if (isValidRecipeSteps(parsedSteps)) steps = parsedSteps;
    } catch {
      // ignore invalid recipe steps JSON
    }
  }
  let domains: string[] | undefined;
  const domainsRaw = str(nb['domains-json']);
  if (domainsRaw) {
    try {
      const parsed = JSON.parse(domainsRaw);
      if (Array.isArray(parsed) && parsed.every(d => typeof d === 'string' && d.trim().length > 0)) {
        domains = parsed.map(d => d.trim());
      }
    } catch {
      // ignore invalid domains JSON
    }
  }
  let locators: Record<string, LocatorSpec[]> | undefined;
  const locatorsRaw = str(nb['locators-json']);
  if (locatorsRaw) {
    try {
      const parsed = JSON.parse(locatorsRaw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const clean: Record<string, LocatorSpec[]> = {};
        for (const [key, list] of Object.entries(parsed as Record<string, unknown>)) {
          if (Array.isArray(list)) {
            const validList = list.filter(isValidLocatorSpec);
            if (validList.length > 0) clean[key] = validList;
          }
        }
        if (Object.keys(clean).length > 0) locators = clean;
      }
    } catch {
      // ignore invalid locators JSON
    }
  }
  let waitPolicy: WaitPolicy | undefined;
  const waitPolicyRaw = str(nb['wait-policy-json']);
  if (waitPolicyRaw) {
    try {
      waitPolicy = sanitizeWaitPolicy(JSON.parse(waitPolicyRaw));
    } catch {
      // ignore invalid waitPolicy JSON
    }
  }
  return {
    name,
    description: str(yaml.description) ?? '',
    text: match[2].replace(/\s+$/, ''),
    ...(startUrl && isStartUrl(startUrl) ? { startUrl } : {}),
    ...(mode === 'ask' || mode === 'auto' ? { mode } : {}),
    ...(provider && model ? { model: { providerId: provider, model } } : {}),
    ...(kind === 'prompt' || kind === 'recipe' ? { kind } : {}),
    ...(zeroTool ? { zeroTool: true } : {}),
    ...(steps ? { steps } : {}),
    ...(domains?.length ? { domains } : {}),
    ...(locators ? { locators } : {}),
    ...(waitPolicy ? { waitPolicy } : {}),
  };
}

export interface SavedShortcut extends Shortcut {
  id: string;
  pinned: boolean;
  updatedAt: string;
}

function read(stored: StoredShortcut): SavedShortcut | null {
  const parsed = parseSkillMd(stored.text);
  return parsed ? { ...parsed, id: stored.id, pinned: stored.pinned, updatedAt: stored.updatedAt } : null;
}

/** Pinned first, then by name: the launcher's order. */
export function launcherOrder(list: SavedShortcut[]): SavedShortcut[] {
  return [...list].sort((a, b) => Number(b.pinned) - Number(a.pinned) || a.name.localeCompare(b.name));
}

export async function listShortcuts(): Promise<SavedShortcut[]> {
  const all = await (await db()).getAll('shortcuts');
  return launcherOrder(all.map(read).filter((s): s is SavedShortcut => !!s));
}

/** Writes a shortcut: a new one without `id`. Returns its id. */
export async function saveShortcut(s: Shortcut & { id?: string; pinned?: boolean }): Promise<string> {
  const id = s.id ?? newId();
  await (
    await db()
  ).put('shortcuts', { id, text: toSkillMd(s), pinned: !!s.pinned, updatedAt: new Date().toISOString() });
  notify();
  return id;
}

export async function setPinned(id: string, pinned: boolean): Promise<void> {
  const database = await db();
  const stored = await database.get('shortcuts', id);
  if (!stored) return;
  await database.put('shortcuts', { ...stored, pinned, updatedAt: new Date().toISOString() });
  notify();
}

export async function deleteShortcut(id: string): Promise<void> {
  await (await db()).delete('shortcuts', id);
  notify();
}

export async function clearShortcuts(): Promise<void> {
  await (await db()).clear('shortcuts');
  notify();
}

const BUILTIN_SEEDED_KEY = 'nb.builtinRecipesSeeded';

/** Seeds built-in HARPA-style recipes into the shortcuts store once so they appear in Side Panel, Settings, and Mini-Rail. */
export async function ensureBuiltinRecipes(): Promise<void> {
  if (typeof chrome !== 'undefined' && chrome.storage?.local) {
    const flag = await chrome.storage.local.get(BUILTIN_SEEDED_KEY).catch(() => ({}));
    if ((flag as Record<string, unknown>)[BUILTIN_SEEDED_KEY]) return;
  }
  const existing = await listShortcuts().catch(() => []);
  const existingNames = new Set(existing.map(s => s.name));
  for (const r of BUILTIN_RECIPES) {
    if (!existingNames.has(r.name)) {
      await saveShortcut({ ...r, pinned: true });
    }
  }
  if (typeof chrome !== 'undefined' && chrome.storage?.local) {
    await chrome.storage.local.set({ [BUILTIN_SEEDED_KEY]: true }).catch(() => undefined);
  }
}

// The panel and the settings page are separate documents: a change in one reaches the other through a broadcast.
const CHANNEL = 'nb-shortcuts';

function notify(): void {
  if (typeof BroadcastChannel === 'undefined') return;
  const channel = new BroadcastChannel(CHANNEL);
  channel.postMessage('changed');
  channel.close();
}

/** Calls `listener` when shortcuts change in any of the extension's pages. */
export function onShortcutsChanged(listener: () => void): () => void {
  if (typeof BroadcastChannel === 'undefined') return () => undefined;
  const channel = new BroadcastChannel(CHANNEL);
  channel.onmessage = () => listener();
  return () => channel.close();
}
