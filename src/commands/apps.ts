import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Command, Option } from 'commander';
import type { Env } from '../env.js';
import { ApiError, CliError, EXIT } from '../errors.js';
import { loadSavedToken, loadToken, saveToken } from '../config.js';
import { PROJECT_FILE, findProjectRoot } from '../project.js';
import { table } from '../output.js';
import { APPS_SCOPE, DEFAULT_EXPIRES_DAYS, browserSignIn } from './account.js';
import {
  DEFAULT_PORTS,
  ENV_APP,
  ENV_FILE,
  ENV_KEY,
  TEMPLATE_NAMES,
  checklistLines,
  ensureGitignore,
  isEmptyForTemplate,
  packageName,
  readEnvFile,
  scaffold,
  titleFromFolder,
  writeAgentFiles,
  writeEnvLocal,
  type FileAction,
  type Quickstart,
  type TemplateName,
} from '../app/scaffold.generated.js';

// Developer projects (Terminal SDK, docs/public-api/developer-apps.md): `chartnaut init --project`
// and `chartnaut project list | create | key | check`. Projects were called apps until 0.5.0:
// `chartnaut app …` and `init --app` still work as hidden aliases, and the HTTP calls still go to
// the /apps routes (the server keeps them for good; /projects is an alias of them). A project is
// the Chartnaut side of what someone builds; the "project folder" is the local folder holding
// chartnaut.json (../project.ts). They need a key with the opt-in apps:write scope (the wire name
// stays); a login without it is replaced by a browser sign-in that asks for it. Live keys are
// never made here: the server has no route for them, and its refusal names the Developers page.
//
// A Test key's secret goes into .env.local and nowhere else: never to stdout or stderr, not even
// with --json (the field is replaced by where it was written).

interface App {
  slug: string;
  name: string;
  role?: string;
  manage_url?: string;
  test_sites?: string[];
  readiness?: Record<string, unknown>;
}

interface CreatedKey {
  key?: Record<string, unknown>;
  secret: string;
}

/** A key with apps:write: the current login when it has it, else a browser sign-in asking for it. */
export async function appsToken(env: Env, openBrowser: boolean): Promise<string> {
  const current = loadToken(env.ctx);
  const fromEnv = Boolean(env.ctx.env.CHARTNAUT_TOKEN?.trim());
  if (current) {
    try {
      const me = (await env.client.get<any>('/me', { token: current, retries: 0 })).data;
      if ((me?.token?.scopes ?? []).includes(APPS_SCOPE)) return current;
    } catch (e) {
      if (!(e instanceof ApiError) || e.status !== 401) throw e;
    }
    if (fromEnv) {
      throw new CliError(
        'error: forbidden_scope: CHARTNAUT_TOKEN cannot create developer projects (it lacks the apps:write permission). Unset it to sign in through your browser, or use a key that has it.',
        EXIT.AUTH,
      );
    }
  }
  env.err('Signing in with the permission to create developer projects and Test keys (apps:write).');
  const signIn = await browserSignIn(env, openBrowser, DEFAULT_EXPIRES_DAYS, [APPS_SCOPE]);
  const me = (await env.client.get<any>('/me', { token: signIn.token })).data;
  const saved = loadSavedToken(env.ctx);
  if (saved && saved !== signIn.token) {
    // The new key carries everything the old one did, plus apps:write: retire the old one.
    await env.client.post('/auth/revoke', { token: saved, retries: 0 }).catch(() => undefined);
  }
  saveToken(env.ctx, signIn.token, me?.token && 'expires_at' in me.token ? me.token.expires_at : signIn.expires_at);
  env.err(`Signed in as ${me?.user ?? '?'}.`);
  return signIn.token;
}

const enc = (slug: string) => encodeURIComponent(slug);

/** The project named by the argument, else this folder's (.env.local, then chartnaut.json), else the only one. */
async function resolveSlug(env: Env, token: string, arg: string | undefined): Promise<string> {
  const named = arg?.trim().toLowerCase() || projectApp(env.ctx.cwd);
  if (named) return named;
  const apps = ((await env.client.get<any>('/apps', { token })).data?.data ?? []) as App[];
  if (apps.length === 1) return apps[0]!.slug;
  if (apps.length === 0) throw new CliError('error: not_found: you have no developer projects yet. Run chartnaut init --project (or chartnaut project create <name>).', EXIT.USAGE);
  throw new CliError(`error: invalid_request: you have ${apps.length} projects: name one (${apps.map((a) => a.slug).join(', ')}).`, EXIT.USAGE);
}

/** This folder's project: CHARTNAUT_APP in .env.local, else `app` in the nearest chartnaut.json (both keep their pre-0.5.0 names: they are in people's files). */
export function projectApp(cwd: string): string | undefined {
  const fromEnv = readEnvFile(path.join(cwd, ENV_FILE))[ENV_APP]?.trim();
  if (fromEnv) return fromEnv;
  const root = findProjectRoot(cwd);
  if (!root) return undefined;
  try {
    const app = JSON.parse(fs.readFileSync(path.join(root, PROJECT_FILE), 'utf8'))?.app;
    return typeof app === 'string' && app ? app : undefined;
  } catch {
    return undefined;
  }
}

/** Sets `app` (the project's slug) in ./chartnaut.json, keeping every other key. */
function writeProjectApp(dir: string, slug: string): FileAction {
  const file = path.join(dir, PROJECT_FILE);
  let project: any = {};
  if (fs.existsSync(file)) {
    try {
      project = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
      return { file: PROJECT_FILE, action: 'left alone (not valid JSON; fix it by hand)' };
    }
    if (!project || typeof project !== 'object' || Array.isArray(project)) return { file: PROJECT_FILE, action: 'left alone (not a JSON object)' };
    if (project.app === slug) return { file: PROJECT_FILE, action: 'unchanged' };
  }
  const existed = fs.existsSync(file);
  project.app = slug;
  fs.writeFileSync(file, JSON.stringify(project, null, 2) + '\n');
  return { file: PROJECT_FILE, action: existed ? `set "app" to ${slug}` : `created ("app": ${slug})` };
}

/** What --json shows for a created key: never the secret. */
function redact(key: CreatedKey | undefined): Record<string, unknown> | undefined {
  if (!key) return undefined;
  const { secret: _secret, ...rest } = key;
  return { ...rest, secret: `written to ${ENV_FILE} as ${ENV_KEY}` };
}

function keyName(): string {
  return `chartnaut init on ${os.hostname()}`.slice(0, 60);
}

/** Picks the project for init: the slug given, this folder's, a new one by --name, the only one, or asks. */
async function pickApp(env: Env, token: string, slug: string | undefined, name: string | undefined): Promise<{ app: App; created?: CreatedKey }> {
  const create = async (n: string) => {
    const r = (await env.client.post<any>('/apps', { token, body: { name: n } })).data;
    return { app: r.app as App, created: r.test_key as CreatedKey };
  };
  if (name?.trim()) return create(name.trim());
  const known = slug?.trim().toLowerCase() || projectApp(env.ctx.cwd);
  if (known) {
    try {
      return { app: (await env.client.get<App>(`/apps/${enc(known)}`, { token })).data };
    } catch (e) {
      // A slug typed on the command line must exist; one remembered by the folder may be stale.
      if (slug || !(e instanceof ApiError) || e.status !== 404) throw e;
      env.err(`This folder named the project ${known}, which you no longer have; picking another.`);
    }
  }
  const apps = ((await env.client.get<any>('/apps', { token })).data?.data ?? []) as App[];
  const suggested = titleFromFolder(env.ctx.cwd);
  if (apps.length === 0) {
    const answer = await env.ctx.ask(`Name your project (${suggested}): `);
    return create(answer?.trim() || suggested);
  }
  if (apps.length === 1 && apps[0]) {
    env.err(`Using your project ${apps[0].name} (${apps[0].slug}). Pass --name to make a new one.`);
    return { app: apps[0] };
  }
  const lines = apps.map((a, i) => `  ${i + 1}) ${a.name} (${a.slug})`);
  const answer = await env.ctx.ask(`Which project?\n${lines.join('\n')}\n  n) a new project\nChoose 1-${apps.length} or n: `);
  if (answer === null) {
    throw new CliError(`error: invalid_request: you have ${apps.length} projects: name one (chartnaut init --project <slug>) or pass --name to make a new one. Yours: ${apps.map((a) => a.slug).join(', ')}`, EXIT.USAGE);
  }
  const a = answer.trim().toLowerCase();
  if (a === 'n' || a === 'new') {
    const n = await env.ctx.ask(`Name your project (${suggested}): `);
    return create(n?.trim() || suggested);
  }
  const chosen = apps[Number(a) - 1] ?? apps.find((x) => x.slug === a);
  if (!chosen) throw new CliError(`error: invalid_request: ${answer.trim()} is not one of the choices.`, EXIT.USAGE);
  return { app: chosen };
}

export interface InitProjectOptions {
  name?: string;
  template?: string;
  port?: string;
  browser?: boolean;
  check?: boolean;
}

/** `chartnaut init --project [slug]` (and the hidden `--app [slug]`). */
export async function initProject(env: Env, slugArg: string | undefined, opts: InitProjectOptions, cmd: Command): Promise<void> {
  const root = env.ctx.cwd;
  const empty = isEmptyForTemplate(root);
  let template: TemplateName | undefined;
  if (opts.template === undefined) template = empty ? 'next' : undefined;
  else if (opts.template === 'none') template = undefined;
  else if ((TEMPLATE_NAMES as string[]).includes(opts.template)) template = opts.template as TemplateName;
  else throw new CliError(`error: invalid_request: --template is ${[...TEMPLATE_NAMES, 'none'].join(', ')}`, EXIT.USAGE);
  if (template && !empty) {
    throw new CliError('error: invalid_request: a template needs an empty folder, and this one has files. Run without --template to set up the project in this folder, or use npm create @chartnaut/app <folder>.', EXIT.USAGE);
  }
  let port = template ? DEFAULT_PORTS[template] : 3000;
  if (opts.port !== undefined) {
    port = Number(opts.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new CliError('error: invalid_request: --port is a port number, 1-65535', EXIT.USAGE);
  }

  const token = await appsToken(env, opts.browser !== false);
  const { app, created } = await pickApp(env, token, slugArg, opts.name);
  const files: FileAction[] = [];

  // The Test key: the one a new project came with; else the one already in .env.local for it;
  // else a new one.
  const current = readEnvFile(path.join(root, ENV_FILE));
  let keyAction: string;
  let key: CreatedKey | undefined = created;
  if (!key && current[ENV_APP] === app.slug && current[ENV_KEY]?.startsWith('cn_partner_test_')) {
    keyAction = 'kept the Test key already in .env.local';
    files.push(writeEnvLocal(root, { [ENV_APP]: app.slug }));
  } else {
    key ??= (await env.client.post<CreatedKey>(`/apps/${enc(app.slug)}/keys`, { token, body: { name: keyName() } })).data;
    if (typeof key?.secret !== 'string' || !key.secret) throw new CliError('error: internal: Chartnaut did not return a Test key. Make one on the Developers page.', EXIT.RETRYABLE);
    keyAction = `wrote a new Test key to ${ENV_FILE}`;
    files.push(writeEnvLocal(root, { [ENV_KEY]: key.secret, [ENV_APP]: app.slug }));
  }

  // localhost is allowed in Test with nothing stored: the sites route answers automatic.
  const site = (await env.client.post<any>(`/apps/${enc(app.slug)}/sites`, { token, body: { origin: `http://localhost:${port}` } })).data;

  files.push(writeProjectApp(root, app.slug));
  const vars = { name: packageName(root), title: app.name, app: app.slug, port };
  files.push(...writeAgentFiles(root, vars));
  if (template) files.push(...scaffold(root, template, vars));
  // After the template, which may bring its own .gitignore: one row for it, not "created" then "kept".
  const ignore = ensureGitignore(root);
  const listed = files.findIndex((f) => f.file === ignore.file);
  if (listed < 0) files.push(ignore);
  else if (!ignore.action.startsWith('already')) files[listed] = ignore;

  let check: Quickstart | undefined;
  if (opts.check !== false) check = (await env.client.get<Quickstart>(`/apps/${enc(app.slug)}/quickstart`, { token })).data;

  if (env.isJson(cmd)) {
    return env.printJson({ app, test_key: redact(key), key: keyAction, site, template: template ?? null, files, quickstart: check ?? null });
  }
  env.out(`${created ? 'Created' : 'Using'} the project ${app.name} (${app.slug}); ${keyAction} (${ENV_KEY}, never printed).`);
  env.out(site?.automatic ? `http://localhost:${port} is allowed: every localhost port is, in Test.` : `Added http://localhost:${port} as a Test site.`);
  env.out(table(['file', 'what happened'], files.map((f) => [f.file, f.action])));
  if (template) env.out(`Next: npm install, then npm run dev and open http://localhost:${port}.`);
  if (check) {
    env.out('');
    env.out(`Checklist for ${app.name}:`);
    for (const l of checklistLines(check)) env.out(l);
  }
}

/**
 * `chartnaut project …`, and `chartnaut app …` as a hidden alias (its name before 0.5.0): the same
 * subcommands on both, only `project` listed in help.
 */
export function registerProjects(program: Command, env: Env): void {
  const description = 'your developer projects (the Chartnaut terminal on your own site): list, create, Test keys and the setup checklist';
  addProjectCommands(program.command('project').description(description), env);
  addProjectCommands(program.command('app', { hidden: true }).description(`${description} (old name of chartnaut project)`), env);
}

function addProjectCommands(parent: Command, env: Env): void {
  const browser = () => new Option('--no-browser', 'print the sign-in link instead of opening it');

  parent
    .command('list')
    .description('your developer projects')
    .addOption(browser())
    .action(async (opts: { browser?: boolean }, cmd: Command) => {
      const token = await appsToken(env, opts.browser !== false);
      const r = (await env.client.get<any>('/apps', { token })).data;
      if (env.isJson(cmd)) return env.printJson(r);
      const apps = (r?.data ?? []) as App[];
      if (apps.length === 0) return env.out('No projects yet. Run chartnaut init --project in your project folder.');
      env.out(table(['slug', 'name', 'role', 'live'], apps.map((a) => [a.slug, a.name, a.role, (a.readiness as any)?.live ? 'yes' : 'not yet'])));
    });

  parent
    .command('create')
    .description(`a new project; its first Test key goes into ${ENV_FILE} here`)
    .argument('<name>', "the project's name, as people who connect will see it")
    .addOption(browser())
    .action(async (name: string, opts: { browser?: boolean }, cmd: Command) => {
      const token = await appsToken(env, opts.browser !== false);
      const r = (await env.client.post<any>('/apps', { token, body: { name } })).data;
      const a = r.app as App;
      const f = writeEnvLocal(env.ctx.cwd, { [ENV_KEY]: r.test_key.secret, [ENV_APP]: a.slug });
      if (env.isJson(cmd)) return env.printJson({ ...r, test_key: redact(r.test_key) });
      env.out(`Created project ${a.name} (${a.slug}). Its Test key is in ${ENV_FILE} as ${ENV_KEY} (${f.action}).`);
    });

  parent
    .command('key')
    .description(`a new Test key for a project, written to ${ENV_FILE} in place of the old one (Live keys: the Developers page)`)
    .argument('[slug]', "the project (default: this folder's)")
    .addOption(browser())
    .action(async (slugArg: string | undefined, opts: { browser?: boolean }, cmd: Command) => {
      const token = await appsToken(env, opts.browser !== false);
      const slug = await resolveSlug(env, token, slugArg);
      const k = (await env.client.post<CreatedKey>(`/apps/${enc(slug)}/keys`, { token, body: { name: keyName() } })).data;
      const f = writeEnvLocal(env.ctx.cwd, { [ENV_KEY]: k.secret, [ENV_APP]: slug });
      const ignore = ensureGitignore(env.ctx.cwd);
      if (env.isJson(cmd)) return env.printJson(redact(k));
      env.out(`New Test key for ${slug} written to ${ENV_FILE} as ${ENV_KEY} (${f.action}; .gitignore ${ignore.action}).`);
      env.out('The old key keeps working until you revoke it on the Developers page.');
    });

  parent
    .command('check')
    .description('the setup checklist: Test key, first frame from localhost, account linked, and what Live needs')
    .argument('[slug]', "the project (default: this folder's)")
    .addOption(browser())
    .action(async (slugArg: string | undefined, opts: { browser?: boolean }, cmd: Command) => {
      const token = await appsToken(env, opts.browser !== false);
      const slug = await resolveSlug(env, token, slugArg);
      const q = (await env.client.get<Quickstart>(`/apps/${enc(slug)}/quickstart`, { token })).data;
      if (env.isJson(cmd)) return env.printJson(q);
      // The key the project folder would use, without reading it out: only whether there is one.
      const local = readEnvFile(path.join(env.ctx.cwd, ENV_FILE));
      env.out(`Checklist for ${slug}:`);
      for (const l of checklistLines(q)) env.out(l);
      if (local[ENV_APP] === slug && !local[ENV_KEY]) env.out(`${ENV_FILE} has no ${ENV_KEY}: run chartnaut project key.`);
      if ((q.test ?? []).every((s) => s.done)) env.out('Test is done: the terminal works on localhost.');
    });
}
