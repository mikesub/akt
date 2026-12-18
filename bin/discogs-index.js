#!/usr/bin/env node
import { existsSync, renameSync, rmSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { DatabaseSync } from 'node:sqlite';
import { deflateRawSync } from 'node:zlib';
import { FLAGS, INDEX } from '../src/discogs-index.js';
import { decode, discogsName, dumpDate, newestDump, parseMaster, records } from '../src/dumps.js';
import { bare } from '../src/match.js';
import { keysOf, parseRelease } from '../src/releases.js';

const USAGE = `Usage: discogs-index [options]

Build discogs.sqlite (repo root, gitignored), the local copy of Discogs' CC0 dumps the pipeline matches
a track against when MusicBrainz fails for it (src/discogs-index.js): every release with its tracklist,
every master, and the artists dump's name variations. Reads the dumps streamed from the folder
DISCOGS_DUMPS in .env names (the disk must be connected); one pass over each, about an hour and a half in all (about 8 GB).
Writes a new file beside the old one and replaces it at the end, so a failed build leaves the old one.
Run it again after a new dump.

Options:
  --releases <file>  The releases dump (default: the newest in DISCOGS_DUMPS)
  --masters <file>   The masters dump (default: the newest beside it)
  --artists <file>   The artists dump (default: the newest beside it)
  --limit <n>        Only the first n releases (a trial; the file is written as discogs.trial.sqlite)
  -h, --help         Show this help
`;

let opts;
try {
  const { values } = parseArgs({
    options: { releases: { type: 'string' }, masters: { type: 'string' }, artists: { type: 'string' }, limit: { type: 'string' }, help: { type: 'boolean', short: 'h' } },
  });
  if (values.help) {
    process.stdout.write(USAGE);
    process.exit(0);
  }
  opts = { ...values, limit: values.limit ? Number(values.limit) : Infinity };
  opts.releases ??= newestDump('releases');
  opts.masters ??= newestDump('masters');
  opts.artists ??= newestDump('artists');
  for (const kind of ['releases', 'masters', 'artists']) {
    if (!opts[kind] || !existsSync(opts[kind])) throw new Error(`no ${kind} dump: connect the disk DISCOGS_DUMPS in .env is on, or name it with --${kind}`);
  }
} catch (err) {
  process.stderr.write(`${err.message}\n\n${USAGE}`);
  process.exit(2);
}

const target = opts.limit === Infinity ? INDEX : INDEX.replace(/\.sqlite$/, '.trial.sqlite');
const building = `${target}.building`;
rmSync(building, { force: true });
const db = new DatabaseSync(building);
db.exec(`
  PRAGMA journal_mode = OFF; PRAGMA synchronous = OFF; PRAGMA cache_size = -2000000; PRAGMA temp_store = MEMORY;
  CREATE TABLE meta(key TEXT PRIMARY KEY, value TEXT);
  CREATE TABLE releases(id INTEGER PRIMARY KEY, master INT, year INT, flags INT, data BLOB);
  CREATE TABLE names(key TEXT, release INT, PRIMARY KEY (key, release)) WITHOUT ROWID;
  CREATE TABLE aliases(key TEXT, artist INT, PRIMARY KEY (key, artist)) WITHOUT ROWID;
  CREATE TABLE masters(id INTEGER PRIMARY KEY, year INT, data BLOB);
`);
/** records(), stopping after --limit records (a trial). */
async function each(file, tag, fn) {
  let n = 0;
  const stop = new Error('limit');
  try {
    await records(file, tag, (rec) => {
      if (n++ >= opts.limit) throw stop;
      fn(rec);
    });
  } catch (err) {
    if (err !== stop) throw err;
  }
}

const pack = (value) => deflateRawSync(Buffer.from(JSON.stringify(value)));
const started = Date.now();
const minutes = () => `${((Date.now() - started) / 60000).toFixed(1)} min`;

/** Inserts, in transactions of 50,000 rows across all statements, for speed; flush() commits the last. */
let pending = 0;
function batched(sql) {
  const statement = db.prepare(sql);
  return {
    run(...args) {
      if (pending === 0) db.exec('BEGIN');
      statement.run(...args);
      if (++pending === 50_000) this.flush();
    },
    flush() {
      if (pending > 0) db.exec('COMMIT');
      pending = 0;
    },
  };
}

// The artists dump: each Discogs artist's name and name variations, as src/releases.js matchReleases keys them.
{
  const insert = batched('INSERT OR IGNORE INTO aliases VALUES (?, ?)');
  let n = 0;
  await each(opts.artists, 'artist', (rec) => {
    const id = Number(rec.match(/^\s*(?:<artists>\s*)?<artist>\s*<id>(\d+)<\/id>/)?.[1]);
    if (!id) return;
    const names = [
      rec.match(/<name>([\s\S]*?)<\/name>/)?.[1] ?? '',
      ...[...(rec.match(/<namevariations>([\s\S]*?)<\/namevariations>/)?.[1] ?? '').matchAll(/<name>([\s\S]*?)<\/name>/g)].map(([, v]) => v),
    ];
    for (const key of new Set(names.map((v) => bare(discogsName(decode(v)))).filter(Boolean))) insert.run(key, id);
    if (++n % 1_000_000 === 0) console.error(`artists: ${n / 1_000_000}M, ${minutes()}`);
  });
  insert.flush();
  console.error(`artists: ${n} done, ${minutes()}`);
}

// The masters dump: year, title, artists, genres and styles.
{
  const insert = batched('INSERT OR REPLACE INTO masters VALUES (?, ?, ?)');
  let n = 0;
  await each(opts.masters, 'master', (rec) => {
    const m = parseMaster(rec);
    insert.run(m.id, m.year, pack({ title: m.title, artists: m.artists.map(({ id, name }) => ({ id, name })), genres: m.genres, styles: m.styles }));
    if (++n % 500_000 === 0) console.error(`masters: ${n / 1_000_000}M, ${minutes()}`);
  });
  insert.flush();
  console.error(`masters: ${n} done, ${minutes()}`);
}

// The releases dump: every release, its tracklist, and its performers' keys.
{
  const insert = batched('INSERT OR REPLACE INTO releases VALUES (?, ?, ?, ?, ?)');
  const name = batched('INSERT OR IGNORE INTO names VALUES (?, ?)');
  const strip = (artists) => artists.map(({ id, name, anv }) => ({ id, name, ...(anv && { anv }) }));
  let n = 0;
  await each(opts.releases, 'release', (rec) => {
      const r = parseRelease(rec);
      const flags = (r.compilation ? FLAGS.compilation : 0) | (r.reissue ? FLAGS.reissue : 0) | (r.unofficial ? FLAGS.unofficial : 0);
      const tracks = r.tracks.map((t) => ({ titles: t.titles, ...(t.artists.length && { artists: strip(t.artists) }) }));
      insert.run(r.id, r.master, r.year, flags, pack({ title: r.title, artists: strip(r.artists), labels: r.labels, tracks }));
      const keys = new Set();
      for (const a of [...r.artists, ...r.tracks.flatMap((t) => t.artists)]) {
        for (const v of [a.name, a.anv]) for (const k of v ? keysOf(v) : []) keys.add(k);
        if (a.id) keys.add(`#${a.id}`);
      }
      for (const k of keys) name.run(k, r.id);
      if (++n % 1_000_000 === 0) console.error(`releases: ${n / 1_000_000}M, ${minutes()}`);
  });
  insert.flush();
  name.flush();
  console.error(`releases: ${n} done, ${minutes()}`);
}

db.prepare('INSERT INTO meta VALUES (?, ?)').run('dump', dumpDate(opts.releases));
db.prepare('INSERT INTO meta VALUES (?, ?)').run('built', new Date().toISOString());
db.exec('ANALYZE');
db.close();
renameSync(building, target);
console.error(`${target}: built from the dumps of ${dumpDate(opts.releases)}, ${minutes()}`);
