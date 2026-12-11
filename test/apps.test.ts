import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { harness, writeFiles, type Call, type Reply } from './helpers.js';

// `chartnaut init --project` and `chartnaut project …` (Terminal SDK Phase 10D, use case 5.1;
// called apps before 0.5.0), against a fake API: sign-in asks for apps:write, the Test key lands in
// .env.local and is never printed. The CLI still calls the /apps routes: the server keeps them.

const SECRET = 'cn_partner_test_s3cr3tS3CR3Ts3cr3tS3CR3T';
const NEW_TOKEN = 'cn_live_with_apps_write_000000000000000000000000';
const DEFAULT_SCOPES = ['scripts:read', 'scripts:write', 'runs:write'];
const meWith = (scopes: string[]) => ({ user: 'Jane', plan: 'free', token: { name: 'CLI on laptop', scopes, expires_at: '2027-02-18T10:00:00Z' } });

const deviceStart = {
  device_code: 'dev_secret',
  user_code: 'BCDF-GHJK',
  verification_uri: 'https://terminal.chartnaut.com/morpheus/cli-auth',
  verification_uri_complete: 'https://terminal.chartnaut.com/morpheus/cli-auth?code=BCDF-GHJK',
  expires_in: 600,
  interval: 3,
};
const app = { slug: 'acme-desk-k3p9', name: 'Acme Desk', role: 'owner', manage_url: 'https://terminal.chartnaut.com/morpheus/developers/apps/acme-desk-k3p9' };
const quickstart = {
  test: [
    { key: 'test_key', label: 'Test key made', done: true },
    { key: 'first_frame', label: 'First frame', done: false, hint: 'Run your app and open it on localhost.' },
    { key: 'account_linked', label: 'Your account linked', done: false },
  ],
  live: [{ key: 'terms', label: 'Developer terms accepted', done: false }],
  command: 'chartnaut init --project acme-desk-k3p9',
  env_key: 'CHARTNAUT_SECRET_KEY',
};

/** /me answers by which key asks: the sign-in key has apps:write, any other has the defaults. */
function me(call: Call): Reply {
  return { json: meWith(call.headers.authorization === `Bearer ${NEW_TOKEN}` ? [...DEFAULT_SCOPES, 'apps:write'] : DEFAULT_SCOPES) };
}

function appRoutes(extra: Record<string, any> = {}) {
  return {
    'POST /auth/device': { json: deviceStart },
    'POST /auth/token': { json: { token: NEW_TOKEN, name: 'CLI on laptop', expires_in_days: 90 } },
    'GET /me': me,
    'POST /auth/revoke': { status: 204 },
    'GET /apps': { json: { data: [], plan: { max: 1, plan: 'free' } } },
    'POST /apps': { status: 201, json: { app, test_key: { key: { id: 'key_1', env: 'test' }, secret: SECRET } } },
    'GET /apps/acme-desk-k3p9': { json: app },
    'POST /apps/acme-desk-k3p9/keys': { status: 201, json: { key: { id: 'key_2', env: 'test' }, secret: SECRET } },
    'POST /apps/acme-desk-k3p9/sites': { json: { origin: 'http://localhost:3000', wildcard: false, automatic: true } },
    'GET /apps/acme-desk-k3p9/quickstart': { json: quickstart },
    ...extra,
  };
}

const read = (dir: string, rel: string) => fs.readFileSync(path.join(dir, rel), 'utf8');
const printed = (h: { out: () => string; err: () => string }) => h.out() + '\n' + h.err();

test('init --project in an empty folder: signs in asking for apps:write, creates the project, writes the key, the guide, the skill and the Next.js template, then the checklist', async () => {
  const h = harness(appRoutes(), { env: { CHARTNAUT_TOKEN: '' } });
  assert.equal(await h.run('init', '--project'), 0, h.err());

  const device = h.calls.find((c) => c.url.pathname.endsWith('/auth/device'))!;
  assert.deepEqual(device.body.scopes, ['apps:write']);
  assert.match(h.err(), /BCDF-GHJK/);
  assert.equal(JSON.parse(read(h.home, '.config/chartnaut/credentials.json')).token, NEW_TOKEN, 'the new login is saved');

  const create = h.calls.find((c) => c.method === 'POST' && c.url.pathname === '/v1/apps')!;
  assert.equal(create.headers.authorization, `Bearer ${NEW_TOKEN}`);
  assert.equal(typeof create.body.name, 'string');
  assert.equal(h.calls.some((c) => c.url.pathname.endsWith('/keys')), false, 'a new project comes with its Test key');

  const env = read(h.cwd, '.env.local');
  assert.match(env, new RegExp(`^CHARTNAUT_SECRET_KEY=${SECRET}$`, 'm'));
  assert.match(env, /^CHARTNAUT_APP=acme-desk-k3p9$/m);
  if (process.platform !== 'win32') assert.equal(fs.statSync(path.join(h.cwd, '.env.local')).mode & 0o777, 0o600);
  assert.doesNotMatch(printed(h), new RegExp(SECRET), 'the key is never printed');
  assert.doesNotMatch(printed(h), new RegExp(NEW_TOKEN));

  assert.deepEqual(h.calls.find((c) => c.url.pathname.endsWith('/sites'))!.body, { origin: 'http://localhost:3000' });
  assert.match(h.out(), /Created the project Acme Desk \(acme-desk-k3p9\)/);
  assert.match(h.out(), /localhost:3000 is allowed/);
  assert.equal(JSON.parse(read(h.cwd, 'chartnaut.json')).app, 'acme-desk-k3p9');
  assert.match(read(h.cwd, '.gitignore'), /\.env\*\.local/);
  for (const f of ['AGENTS.md', 'CLAUDE.md']) assert.match(read(h.cwd, f), /chartnaut-app:begin[\s\S]*`acme-desk-k3p9`[\s\S]*chartnaut-app:end/);
  assert.match(read(h.cwd, '.claude/skills/chartnaut-sdk/SKILL.md'), /^---\nname: chartnaut-sdk/);
  assert.match(read(h.cwd, 'app/api/chartnaut/frame/route.ts'), /frameRoute\(/);
  assert.match(read(h.cwd, 'app/page.tsx'), /<Terminal/);
  assert.match(read(h.cwd, 'package.json'), /"next dev -p 3000"/);

  assert.ok(h.calls.some((c) => c.url.pathname.endsWith('/quickstart')));
  assert.match(h.out(), /done   Test key made/);
  assert.match(h.out(), /to do  First frame: Run your app/);
});

test('init --project replaces a login without apps:write and retires the old key', async () => {
  const h = harness(appRoutes(), { env: { CHARTNAUT_TOKEN: '' } });
  writeFiles(h.home, { '.config/chartnaut/credentials.json': JSON.stringify({ token: 'cn_live_old_login_000000000000000000000000000' }) });
  writeFiles(h.cwd, { 'package.json': '{}' });
  assert.equal(await h.run('init', '--project', 'acme-desk-k3p9', '--no-check'), 0, h.err());
  assert.ok(h.calls.some((c) => c.url.pathname.endsWith('/auth/device')));
  const revoke = h.calls.find((c) => c.url.pathname.endsWith('/auth/revoke'))!;
  assert.equal(revoke.headers.authorization, 'Bearer cn_live_old_login_000000000000000000000000000');
  assert.equal(JSON.parse(read(h.home, '.config/chartnaut/credentials.json')).token, NEW_TOKEN);
  // An existing project gets a new Test key; a folder with files gets no template.
  assert.ok(h.calls.some((c) => c.url.pathname === '/v1/apps/acme-desk-k3p9/keys'));
  assert.equal(fs.existsSync(path.join(h.cwd, 'app')), false);
  assert.equal(read(h.cwd, 'package.json'), '{}');
  assert.equal(h.calls.some((c) => c.url.pathname.endsWith('/quickstart')), false, '--no-check');
});

test('init --project keeps a login that already has apps:write (no sign-in)', async () => {
  const h = harness(appRoutes({ 'GET /me': { json: meWith([...DEFAULT_SCOPES, 'apps:write']) } }));
  writeFiles(h.cwd, { 'index.html': '' });
  assert.equal(await h.run('init', '--project', 'acme-desk-k3p9'), 0, h.err());
  assert.equal(h.calls.some((c) => c.url.pathname.includes('/auth/')), false);
  assert.equal(h.calls.find((c) => c.url.pathname.endsWith('/keys'))!.headers.authorization, 'Bearer cn_test_token');
});

test('init --project refuses a CHARTNAUT_TOKEN without apps:write rather than sign in over it', async () => {
  const h = harness(appRoutes());
  assert.equal(await h.run('init', '--project'), 3);
  assert.match(h.err(), /CHARTNAUT_TOKEN cannot create developer projects/);
  assert.equal(h.calls.some((c) => c.url.pathname.includes('/auth/device')), false);
});

test('init --project keeps the Test key already in .env.local for the same project', async () => {
  const h = harness(appRoutes({ 'GET /me': { json: meWith([...DEFAULT_SCOPES, 'apps:write']) } }));
  writeFiles(h.cwd, { '.env.local': `DATABASE_URL=x\nCHARTNAUT_SECRET_KEY=cn_partner_test_existing\nCHARTNAUT_APP=acme-desk-k3p9\n`, 'src/x.ts': '' });
  assert.equal(await h.run('init', '--project'), 0, h.err());
  assert.equal(h.calls.some((c) => c.url.pathname.endsWith('/keys')), false);
  assert.equal(h.calls.some((c) => c.method === 'POST' && c.url.pathname === '/v1/apps'), false, 'the folder named its project');
  assert.match(read(h.cwd, '.env.local'), /^DATABASE_URL=x\nCHARTNAUT_SECRET_KEY=cn_partner_test_existing\nCHARTNAUT_APP=acme-desk-k3p9\n$/);
  assert.match(h.out(), /kept the Test key already in .env.local/);
});

test('init --project with several projects and no terminal names them and stops', async () => {
  const h = harness(
    appRoutes({
      'GET /me': { json: meWith([...DEFAULT_SCOPES, 'apps:write']) },
      'GET /apps': { json: { data: [app, { slug: 'other-a1b2', name: 'Other' }] } },
    }),
  );
  assert.equal(await h.run('init', '--project'), 4);
  assert.match(h.err(), /acme-desk-k3p9, other-a1b2/);
  assert.equal(fs.existsSync(path.join(h.cwd, '.env.local')), false);
});

test('init --project with several projects on a terminal asks which', async () => {
  const h = harness(
    appRoutes({
      'GET /me': { json: meWith([...DEFAULT_SCOPES, 'apps:write']) },
      'GET /apps': { json: { data: [{ slug: 'other-a1b2', name: 'Other' }, app] } },
    }),
    { answers: ['2'] },
  );
  writeFiles(h.cwd, { 'go.mod': '' });
  assert.equal(await h.run('init', '--project'), 0, h.err());
  assert.match(h.asked[0]!, /^Which project\?\n {2}1\) Other \(other-a1b2\)/);
  assert.match(h.asked[0]!, /n\) a new project/);
  assert.match(read(h.cwd, '.env.local'), /CHARTNAUT_APP=acme-desk-k3p9/);
});

test('init --project --template in a folder with files is refused before anything happens', async () => {
  const h = harness(appRoutes());
  writeFiles(h.cwd, { 'package.json': '{}' });
  assert.equal(await h.run('init', '--project', '--template', 'next'), 4);
  assert.match(h.err(), /needs an empty folder/);
  assert.equal(h.calls.length, 0);
  assert.equal(await h.run('init', '--project', '--template', 'svelte'), 4);
  assert.equal(await h.run('init', '--name', 'X'), 4, '--name goes with --project');
  assert.match(h.err(), /--name goes with --project/);
});

test('init --project --template vite-express --port 5174: that template on that port', async () => {
  const h = harness(appRoutes({ 'GET /me': { json: meWith([...DEFAULT_SCOPES, 'apps:write']) }, 'POST /apps/acme-desk-k3p9/sites': { json: { automatic: true } } }));
  assert.equal(await h.run('init', '--project', '--template', 'vite-express', '--port', '5174', '--name', 'Acme Desk'), 0, h.err());
  assert.deepEqual(h.calls.find((c) => c.method === 'POST' && c.url.pathname === '/v1/apps')!.body, { name: 'Acme Desk' });
  assert.deepEqual(h.calls.find((c) => c.url.pathname.endsWith('/sites'))!.body, { origin: 'http://localhost:5174' });
  assert.match(read(h.cwd, 'vite.config.ts'), /port: 5174/);
  assert.match(read(h.cwd, 'server.ts'), /frameRouteExpress/);
});

test('init --project --json: the project, files and checklist, and the secret replaced by where it went', async () => {
  const h = harness(appRoutes({ 'GET /me': { json: meWith([...DEFAULT_SCOPES, 'apps:write']) } }));
  assert.equal(await h.run('init', '--project', '--json'), 0, h.err());
  const out = JSON.parse(h.out());
  assert.equal(out.app.slug, 'acme-desk-k3p9');
  assert.equal(out.test_key.secret, 'written to .env.local as CHARTNAUT_SECRET_KEY');
  assert.equal(out.template, 'next');
  assert.ok(Array.isArray(out.quickstart.test));
  assert.doesNotMatch(printed(h), new RegExp(SECRET));
});

test('project check: the folder’s project, its checklist, in plain lines', async () => {
  const h = harness(appRoutes({ 'GET /me': { json: meWith([...DEFAULT_SCOPES, 'apps:write']) } }));
  writeFiles(h.cwd, { '.env.local': 'CHARTNAUT_SECRET_KEY=cn_partner_test_x\nCHARTNAUT_APP=acme-desk-k3p9\n' });
  assert.equal(await h.run('project', 'check'), 0, h.err());
  assert.equal(h.calls.at(-1)!.url.pathname, '/v1/apps/acme-desk-k3p9/quickstart');
  assert.match(h.out(), /Checklist for acme-desk-k3p9/);
  assert.match(h.out(), /^Test$/m);
  assert.match(h.out(), /Live \(on the Developers page\)/);
  assert.doesNotMatch(h.out(), /cn_partner_test_x/);
});

test('project check with no project named and one project: that one; with none: says how to make one', async () => {
  const one = harness(appRoutes({ 'GET /me': { json: meWith([...DEFAULT_SCOPES, 'apps:write']) }, 'GET /apps': { json: { data: [app] } } }));
  assert.equal(await one.run('project', 'check'), 0, one.err());
  const none = harness(appRoutes({ 'GET /me': { json: meWith([...DEFAULT_SCOPES, 'apps:write']) } }));
  assert.equal(await none.run('project', 'check'), 4);
  assert.match(none.err(), /no developer projects yet\. Run chartnaut init --project \(or chartnaut project create <name>\)/);
});

test('project key: a new Test key into .env.local, never printed, --json redacted', async () => {
  const h = harness(appRoutes({ 'GET /me': { json: meWith([...DEFAULT_SCOPES, 'apps:write']) } }));
  writeFiles(h.cwd, { '.env.local': 'OTHER=1\nCHARTNAUT_SECRET_KEY=cn_partner_test_old\n' });
  assert.equal(await h.run('project', 'key', 'acme-desk-k3p9', '--json'), 0, h.err());
  assert.equal(JSON.parse(h.out()).secret, 'written to .env.local as CHARTNAUT_SECRET_KEY');
  assert.match(read(h.cwd, '.env.local'), new RegExp(`^OTHER=1\nCHARTNAUT_SECRET_KEY=${SECRET}\nCHARTNAUT_APP=acme-desk-k3p9\n$`));
  assert.doesNotMatch(printed(h), new RegExp(SECRET));
});

test('project key refused for Live (the server says so) names the Developers page', async () => {
  const h = harness(
    appRoutes({
      'GET /me': { json: meWith([...DEFAULT_SCOPES, 'apps:write']) },
      'POST /apps/acme-desk-k3p9/keys': {
        status: 403,
        json: { error: { code: 'live_keys_browser_only', message: 'Live keys are made on the Developers page in your browser.', details: { url: 'https://terminal.chartnaut.com/morpheus/developers/apps/acme-desk-k3p9/keys' } } },
      },
    }),
  );
  assert.equal(await h.run('project', 'key', 'acme-desk-k3p9'), 3);
  assert.match(h.err(), /open: https:\/\/terminal\.chartnaut\.com\/morpheus\/developers\/apps\/acme-desk-k3p9\/keys/);
});

test('project create and project list', async () => {
  const h = harness(appRoutes({ 'GET /me': { json: meWith([...DEFAULT_SCOPES, 'apps:write']) }, 'GET /apps': { json: { data: [{ ...app, readiness: { live: false } }] } } }));
  assert.equal(await h.run('project', 'create', 'Acme Desk'), 0, h.err());
  assert.match(read(h.cwd, '.env.local'), new RegExp(`CHARTNAUT_SECRET_KEY=${SECRET}`));
  assert.match(h.out(), /Created project Acme Desk \(acme-desk-k3p9\)/);
  assert.equal(await h.run('project', 'list'), 0, h.err());
  assert.match(h.out(), /acme-desk-k3p9\s+Acme Desk\s+owner\s+not yet/);
  assert.doesNotMatch(printed(h), new RegExp(SECRET));
});

test('login --projects asks for apps:write, and signs in again when the saved key lacks it', async () => {
  const h = harness(appRoutes(), { env: { CHARTNAUT_TOKEN: '' } });
  writeFiles(h.home, { '.config/chartnaut/credentials.json': JSON.stringify({ token: 'cn_live_old_login_000000000000000000000000000' }) });
  assert.equal(await h.run('login', '--projects'), 0, h.err());
  assert.deepEqual(h.calls.find((c) => c.url.pathname.endsWith('/auth/device'))!.body.scopes, ['apps:write']);
  assert.match(h.err(), /add the permission to create developer projects/);
  // A plain login sends no scopes.
  const plain = harness(appRoutes(), { env: { CHARTNAUT_TOKEN: '' } });
  assert.equal(await plain.run('login'), 0, plain.err());
  assert.equal(plain.calls.find((c) => c.url.pathname.endsWith('/auth/device'))!.body.scopes, undefined);
});

// Projects were called apps before 0.5.0: the old names keep working, out of help.
test('chartnaut app … and init --app still work, calling the same /apps routes', async () => {
  const h = harness(appRoutes({ 'GET /me': { json: meWith([...DEFAULT_SCOPES, 'apps:write']) }, 'GET /apps': { json: { data: [app] } } }));
  assert.equal(await h.run('app', 'create', 'Acme Desk'), 0, h.err());
  assert.match(h.out(), /Created project Acme Desk \(acme-desk-k3p9\)/);
  assert.equal(await h.run('app', 'list'), 0, h.err());
  assert.match(h.out(), /acme-desk-k3p9\s+Acme Desk/);
  assert.equal(await h.run('app', 'check'), 0, h.err());
  assert.equal(h.calls.at(-1)!.url.pathname, '/v1/apps/acme-desk-k3p9/quickstart');
  assert.equal(await h.run('app', 'key', 'acme-desk-k3p9'), 0, h.err());
  assert.ok(h.calls.some((c) => c.url.pathname === '/v1/apps/acme-desk-k3p9/keys'));

  const init = harness(appRoutes({ 'GET /me': { json: meWith([...DEFAULT_SCOPES, 'apps:write']) } }));
  writeFiles(init.cwd, { 'src/x.ts': '' });
  assert.equal(await init.run('init', '--app', 'acme-desk-k3p9', '--no-check'), 0, init.err());
  assert.match(read(init.cwd, '.env.local'), /^CHARTNAUT_APP=acme-desk-k3p9$/m);
  assert.equal(JSON.parse(read(init.cwd, 'chartnaut.json')).app, 'acme-desk-k3p9');
  assert.ok(init.calls.every((c) => !c.url.pathname.includes('/projects')), 'the CLI calls /apps until the /projects alias is everywhere');

  const both = harness(appRoutes());
  assert.equal(await both.run('init', '--project', 'a', '--app', 'b'), 4);
  assert.match(both.err(), /--app is the old name of --project/);
  assert.equal(both.calls.length, 0);
});

test('login --apps still asks for apps:write', async () => {
  const h = harness(appRoutes(), { env: { CHARTNAUT_TOKEN: '' } });
  assert.equal(await h.run('login', '--apps'), 0, h.err());
  assert.deepEqual(h.calls.find((c) => c.url.pathname.endsWith('/auth/device'))!.body.scopes, ['apps:write']);
  const token = harness(appRoutes(), { env: { CHARTNAUT_TOKEN: '' } });
  assert.equal(await token.run('login', '--token', 'cn_live_x', '--projects'), 4);
  assert.match(token.err(), /--projects applies to browser sign-in/);
});

test('help lists project, --project and --projects, never the old app names', async () => {
  const top = harness({});
  assert.equal(await top.run('--help'), 0, top.err());
  assert.match(top.out(), /^ {2}project\b/m);
  assert.doesNotMatch(top.out(), /^ {2}app\b/m);

  const sub = harness({});
  assert.equal(await sub.run('project', '--help'), 0, sub.err());
  for (const c of ['list', 'create', 'key', 'check']) assert.match(sub.out(), new RegExp(`^ {2}${c}\\b`, 'm'));

  const init = harness({});
  assert.equal(await init.run('init', '--help'), 0, init.err());
  assert.match(init.out(), /--project \[slug\]/);
  assert.match(init.out(), /project folder/);
  assert.doesNotMatch(init.out(), /--app\b/);

  const login = harness({});
  assert.equal(await login.run('login', '--help'), 0, login.err());
  assert.match(login.out(), /--projects/);
  assert.doesNotMatch(login.out(), /--apps\b/);
});

// The scaffold and templates are generated copies of packages/create-chartnaut-app (one source for
// both tools). When that checkout sits beside this one, the copies must match it.
test('src/app/*.generated.ts match packages/create-chartnaut-app', (t) => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const script = path.resolve(here, '../../../packages/create-chartnaut-app/scripts/bundle-templates.mjs');
  if (!fs.existsSync(script)) return t.skip('packages/ is not checked out beside the CLI');
  const r = spawnSync(process.execPath, [script, '--check'], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
});
