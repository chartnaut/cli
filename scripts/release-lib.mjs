/**
 * Release channels for the standalone CLI, shared by build-binaries, publish-r2 and promote-r2.
 *
 *   stable     cli/<version>/…           cli/latest.json            what installs and upgrades get
 *   unstable   cli/unstable/<version>/…  cli/unstable/latest.json   a candidate, for the release gate
 *
 * Everything that touches the bucket goes through a small store ({ get, put }), so the publish and
 * promote steps run the same way against R2 and against the in-memory store the tests use.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const CHANNELS = ['stable', 'unstable'];
export const DEFAULT_RELEASE_BASE = 'https://desktop-updates.chartnaut.com/cli';
export const IMMUTABLE = 'public, max-age=31536000, immutable';
export const NO_CACHE = 'no-cache, max-age=0';

/** The channel from `--channel <name>` / `--channel=<name>`, else CHARTNAUT_CHANNEL, else stable. */
export function channelFrom(argv = [], env = {}) {
  let channel;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--channel') channel = argv[++i];
    else if (a.startsWith('--channel=')) channel = a.slice('--channel='.length);
  }
  channel = (channel ?? env.CHARTNAUT_CHANNEL ?? 'stable').trim();
  if (!CHANNELS.includes(channel)) throw new Error(`unknown channel "${channel}": use ${CHANNELS.join(' or ')}`);
  return channel;
}

/** The bucket key prefix of a channel: `cli/` or `cli/unstable/`. */
export function channelPrefix(channel) {
  if (!CHANNELS.includes(channel)) throw new Error(`unknown channel "${channel}"`);
  return channel === 'stable' ? 'cli/' : `cli/${channel}/`;
}

/** Where a channel's files are served: CHARTNAUT_RELEASE_BASE (the stable root) plus the channel. */
export function releaseBase(channel, env = {}) {
  const root = (env.CHARTNAUT_RELEASE_BASE ?? DEFAULT_RELEASE_BASE).replace(/\/+$/, '');
  return channel === 'stable' ? root : `${root}/${channel}`;
}

export const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const md5 = (buf) => crypto.createHash('md5').update(buf).digest('hex');
/** An S3 ETag as a bare MD5 (quotes off); undefined for a multipart one ("…-N"), which isn't one. */
const etagMd5 = (etag) => {
  const t = String(etag ?? '').replace(/"/g, '');
  return /^[0-9a-f]{32}$/i.test(t) ? t.toLowerCase() : undefined;
};

/** The manifest text. One asset per line on purpose: install.sh reads it with grep/sed, no jq needed. */
export function renderManifest({ version, bun, channel, assets }) {
  const lines = Object.entries(assets).map(([k, v]) => `    "${k}": ${JSON.stringify({ url: v.url, sha256: v.sha256, size: v.size })}`);
  return `{\n  "version": "${version}",\n  "channel": "${channel}",\n  "bun": "${bun}",\n  "assets": {\n${lines.join(',\n')}\n  }\n}\n`;
}

const fileOf = (url) => path.posix.basename(new URL(url).pathname);

/**
 * Refuses a manifest that does not belong to `channel`: every asset URL must sit under
 * /<prefix><version>/ (unless `paths` is false: a build for a custom CHARTNAUT_RELEASE_BASE), and
 * when `dir` is given every file beside it must match its sha256.
 */
export function checkManifest(manifest, channel, dir, { paths = true } = {}) {
  const want = manifest.channel ?? 'stable';
  if (want !== channel) throw new Error(`the manifest was built for the ${want} channel, not ${channel}`);
  const under = `/${channelPrefix(channel)}${manifest.version}/`;
  const entries = Object.entries(manifest.assets ?? {});
  if (!entries.length) throw new Error('the manifest lists no assets');
  for (const [platform, asset] of entries) {
    if (paths && !new URL(asset.url).pathname.includes(under)) throw new Error(`${platform}: ${asset.url} is not under ${under}`);
    if (dir) {
      const file = fileOf(asset.url);
      if (sha256(fs.readFileSync(path.join(dir, file))) !== asset.sha256) throw new Error(`${platform}: ${file} does not match the manifest`);
    }
  }
}

/**
 * Uploads release/ to its channel: binaries and the pinned manifest first, latest.json LAST, so a
 * reader never sees a manifest naming a file that is not there yet.
 */
export async function publishRelease(store, dir, channel, log = () => {}) {
  const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'latest.json'), 'utf8'));
  checkManifest(manifest, channel, dir);
  const prefix = channelPrefix(channel);
  for (const asset of Object.values(manifest.assets)) {
    const file = fileOf(asset.url);
    // Each binary carries its hashes as metadata, so a promote can check the stored bytes from
    // their headers (R2's ETag is the MD5 of what it holds) instead of downloading them.
    const body = fs.readFileSync(path.join(dir, file));
    await store.put(`${prefix}${manifest.version}/${file}`, body, 'application/octet-stream', IMMUTABLE, { sha256: sha256(body), md5: md5(body) });
    log(`${prefix}${manifest.version}/${file}`);
  }
  await store.put(`${prefix}${manifest.version}/manifest.json`, fs.readFileSync(path.join(dir, 'manifest.json')), 'application/json', IMMUTABLE);
  log(`${prefix}${manifest.version}/manifest.json`);
  await store.put(`${prefix}latest.json`, fs.readFileSync(path.join(dir, 'latest.json')), 'application/json', NO_CACHE);
  log(`${prefix}latest.json`);
  return manifest;
}

/**
 * Copies a tested unstable release to stable. Reads the PINNED unstable manifest
 * (cli/unstable/<version>/manifest.json, not unstable/latest.json, which may have moved on),
 * re-checks every binary's sha256 and size against it, copies the binaries to cli/<version>/,
 * writes a stable manifest (URLs under the stable base) to cli/<version>/manifest.json, and
 * cli/latest.json last. A stable binary already at the target key must be byte-identical.
 *
 * On a store that can head and copy (R2), nothing big passes through this machine: a binary is
 * checked from its headers (the sha256 and MD5 publish recorded, and R2's ETag, the MD5 of the
 * bytes it actually holds) and copied inside the bucket. A binary published before those hashes
 * were recorded is downloaded once to check it, and still copied server side. (Downloading and
 * re-uploading ~530 MB used to fill the uplink for minutes.)
 */
export async function promoteRelease(store, version, { stableBase = DEFAULT_RELEASE_BASE, log = () => {} } = {}) {
  const from = channelPrefix('unstable');
  const to = channelPrefix('stable');
  const raw = await store.get(`${from}${version}/manifest.json`);
  if (!raw) throw new Error(`no unstable release ${version}: ${from}${version}/manifest.json is missing`);
  const manifest = JSON.parse(raw.toString('utf8'));
  if (manifest.version !== version) throw new Error(`${from}${version}/manifest.json says version ${manifest.version}`);
  checkManifest(manifest, 'unstable');
  const serverSide = typeof store.head === 'function' && typeof store.copy === 'function';

  const assets = {};
  const writes = [];
  for (const [platform, asset] of Object.entries(manifest.assets)) {
    const file = fileOf(asset.url);
    const src = `${from}${version}/${file}`;
    const dst = `${to}${version}/${file}`;
    const mismatch = () => new Error(`${platform}: ${src} does not match its sha256 in the unstable manifest; nothing was promoted`);
    const sizeOff = (n) => new Error(`${platform}: ${file} is ${n} bytes, the manifest says ${asset.size}`);
    const differs = () => new Error(`${platform}: ${dst} already exists with different content; refusing to overwrite an immutable release`);

    if (!serverSide) {
      const body = await store.get(src);
      if (!body) throw new Error(`${platform}: ${src} is missing`);
      if (sha256(body) !== asset.sha256) throw mismatch();
      if (asset.size !== undefined && body.length !== asset.size) throw sizeOff(body.length);
      const existing = await store.get(dst);
      if (existing && sha256(existing) !== asset.sha256) throw differs();
      assets[platform] = { url: `${stableBase.replace(/\/+$/, '')}/${version}/${file}`, sha256: asset.sha256, size: body.length };
      writes.push({ key: dst, body });
      continue;
    }

    const head = await store.head(src);
    if (!head) throw new Error(`${platform}: ${src} is missing`);
    const stored = etagMd5(head.etag);
    const meta = head.meta ?? {};
    if (meta.sha256 && meta.sha256 !== asset.sha256) throw mismatch();
    // The bytes R2 holds are the ones publish hashed: the ETag (computed by R2) is the MD5 publish
    // recorded from the file it checked against this manifest.
    if (meta.md5 && stored && stored !== meta.md5) throw mismatch();
    if (!(meta.sha256 && meta.md5 && stored)) {
      // Published before the hashes were recorded (or a multipart ETag): check the bytes themselves.
      const body = await store.get(src);
      if (!body) throw new Error(`${platform}: ${src} is missing`);
      if (sha256(body) !== asset.sha256) throw mismatch();
    }
    if (asset.size !== undefined && head.size !== asset.size) throw sizeOff(head.size);
    const there = await store.head(dst);
    if (there) {
      const same = stored && etagMd5(there.etag) === stored;
      if (!same) {
        const existing = await store.get(dst);
        if (!existing || sha256(existing) !== asset.sha256) throw differs();
      }
    }
    assets[platform] = { url: `${stableBase.replace(/\/+$/, '')}/${version}/${file}`, sha256: asset.sha256, size: head.size };
    writes.push({ key: dst, from: src, size: head.size });
  }
  // Every check passed before the first write.
  for (const w of writes) {
    if (w.from) {
      await store.copy(w.from, w.key);
      const got = await store.head(w.key);
      if (!got || got.size !== w.size) throw new Error(`${w.key}: the copy is ${got?.size ?? 'missing'}, expected ${w.size} bytes; latest.json was not moved`);
    } else {
      await store.put(w.key, w.body, 'application/octet-stream', IMMUTABLE);
    }
    log(w.key);
  }
  const stable = renderManifest({ version, bun: manifest.bun, channel: 'stable', assets });
  checkManifest(JSON.parse(stable), 'stable');
  await store.put(`${to}${version}/manifest.json`, Buffer.from(stable), 'application/json', IMMUTABLE);
  log(`${to}${version}/manifest.json`);
  await store.put(`${to}latest.json`, Buffer.from(stable), 'application/json', NO_CACHE);
  log(`${to}latest.json`);
  return JSON.parse(stable);
}

/** The R2 bucket as a store. Needs R2_ENDPOINT, R2_BUCKET, R2_ACCESS_KEY_ID and R2_SECRET_ACCESS_KEY. */
export async function r2Store(env = process.env) {
  for (const name of ['R2_ENDPOINT', 'R2_BUCKET', 'R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY']) {
    if (!env[name]) throw new Error(`${name} is not set`);
  }
  const { CopyObjectCommand, GetObjectCommand, HeadObjectCommand, PutObjectCommand, S3Client } = await import('@aws-sdk/client-s3');
  const client = new S3Client({
    region: 'auto',
    endpoint: env.R2_ENDPOINT,
    credentials: { accessKeyId: env.R2_ACCESS_KEY_ID, secretAccessKey: env.R2_SECRET_ACCESS_KEY },
  });
  return {
    async get(key) {
      try {
        const r = await client.send(new GetObjectCommand({ Bucket: env.R2_BUCKET, Key: key }));
        return Buffer.from(await r.Body.transformToByteArray());
      } catch (e) {
        if (e?.name === 'NoSuchKey' || e?.$metadata?.httpStatusCode === 404) return undefined;
        throw e;
      }
    },
    async put(key, body, contentType, cacheControl, meta) {
      await client.send(new PutObjectCommand({ Bucket: env.R2_BUCKET, Key: key, Body: body, ContentType: contentType, CacheControl: cacheControl, ...(meta ? { Metadata: meta } : {}) }));
    },
    /** Size, ETag and metadata, without the body; undefined when there's no such object. */
    async head(key) {
      try {
        const r = await client.send(new HeadObjectCommand({ Bucket: env.R2_BUCKET, Key: key }));
        return { size: r.ContentLength, etag: r.ETag, meta: r.Metadata ?? {} };
      } catch (e) {
        if (e?.name === 'NotFound' || e?.name === 'NoSuchKey' || e?.$metadata?.httpStatusCode === 404) return undefined;
        throw e;
      }
    },
    /** A copy inside the bucket (nothing downloaded or uploaded); type, cache and metadata come along. */
    async copy(fromKey, toKey) {
      const source = `${env.R2_BUCKET}/${fromKey.split('/').map(encodeURIComponent).join('/')}`;
      await client.send(new CopyObjectCommand({ Bucket: env.R2_BUCKET, Key: toKey, CopySource: source, MetadataDirective: 'COPY' }));
    },
  };
}
