import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { inflateRawSync } from 'node:zlib';
import { titleTest } from './match.js';
import { choose, exact, hostNames, matchable, matchedArtistIds, sameArtistOn } from './releases.js';

/**
 * A local copy of Discogs' CC0 dumps, `discogs.sqlite` at the repo root (gitignored; built by
 * `node bin/discogs-index.js`, an hour and a half from the dumps): every release with its tracklist, every
 * master, and the artists dump's name variations, so that a track can be matched to Discogs offline,
 * by the rules of the releases dump pass (src/releases.js), in milliseconds.
 *
 * Tables: `releases` (id, master, year, flags: 1 compilation, 2 reissue, 4 unofficial; `data`, a
 * deflated JSON of its title, artists, labels and tracks), `names` (each performer's keys, as
 * src/releases.js keysOf gives them, and "#<Discogs artist id>", to the releases they perform on),
 * `aliases` (each Discogs artist's name and name variations, as keys, to its id), `masters` (id, year,
 * `data`: title, artists, genres, styles) and `meta` (the dumps' date).
 *
 * Used by the pipeline (src/pipeline.js): its Discogs step asks here first and the API only for what
 * the index lacks (a release after its dump); and when MusicBrainz fails for a track, Discogs answers
 * from here at once instead of waiting for MusicBrainz's next answer.
 */

export const INDEX = join(import.meta.dirname, '..', 'discogs.sqlite');

export const FLAGS = { compilation: 1, reissue: 2, unofficial: 4 };

let db; // undefined: not opened yet; null: there is no index
function open() {
  if (db !== undefined) return db;
  db = existsSync(INDEX) ? new DatabaseSync(INDEX, { readOnly: true }) : null;
  return db;
}

/** The index's dump date, "2026-10-01", or null when there is no index. */
export function indexDate() {
  return open()?.prepare("SELECT value FROM meta WHERE key = 'dump'").get()?.value ?? null;
}

const unpack = (blob) => JSON.parse(inflateRawSync(blob).toString('utf8'));

/** How each local lookup ended, for the run's summary line. */
export const localStats = { found: 0, missed: 0 };

/**
 * A track's Discogs release, master, labels, genres, styles and year from the local index, as the
 * online lookup (src/discogs.js findOnDiscogs) gives them; null when the index has no match, or when
 * there is no index. A release matches when one of its tracks has the track's title and is credited,
 * on that track or on the release, to the track's first credited name (or a Discogs artist whose
 * name variations include it). Two Discogs artists of that name behind the matches (a namesake), a
 * title too short or generic, and a track only compilations have give no match.
 */
export function findOnLocalDiscogs(track) {
  const index = open();
  if (!index) return null;
  if (!track.artist || !track.track || !matchable(track.track)) {
    localStats.missed++;
    return null;
  }
  const names = hostNames(track.artist);
  const keys = new Set(names);
  // The Discogs artists the host's names are a name variation of.
  const ids = new Set();
  const alias = index.prepare('SELECT artist FROM aliases WHERE key = ?');
  for (const name of names) for (const { artist } of alias.all(name)) ids.add(artist);
  for (const id of ids) keys.add(`#${id}`);

  const byKey = index.prepare('SELECT release FROM names WHERE key = ?');
  const candidates = new Set();
  for (const key of keys) for (const { release } of byKey.all(key)) candidates.add(release);

  const test = titleTest(track.track);
  const getRelease = index.prepare('SELECT id, master, year, flags, data FROM releases WHERE id = ?');
  const list = [];
  for (const id of candidates) {
    const row = getRelease.get(id);
    if (!row) continue;
    const data = unpack(row.data);
    for (const entry of data.tracks) {
      const performers = entry.artists?.length ? entry.artists : data.artists;
      if (!entry.titles.some((title) => title.split(/\s+=\s+/).some(test))) continue;
      if (!sameArtistOn(track.artist, performers, ids)) continue;
      const release = {
        id: row.id, title: data.title, artists: data.artists.map(({ id, name }) => ({ id, name })), year: row.year, master: row.master,
        labels: data.labels, compilation: !!(row.flags & FLAGS.compilation), reissue: !!(row.flags & FLAGS.reissue), unofficial: !!(row.flags & FLAGS.unofficial),
      };
      list.push({ release, entryArtists: performers.map(({ id, name, anv }) => ({ id, name, anv })) });
      break;
    }
  }

  const x = { t: track };
  let matches = list;
  if (matches.length && matchedArtistIds(x, matches).size > 1) matches = []; // a namesake
  // A track with a master already takes a release of that master only.
  if (track.discogs_master_id) matches = matches.filter(({ release }) => release.master === track.discogs_master_id);
  if (!matches.length) {
    localStats.missed++;
    return null;
  }

  const getMaster = index.prepare('SELECT year, data FROM masters WHERE id = ?');
  const masterYears = new Map();
  for (const { release } of matches) if (release.master && !masterYears.has(release.master)) masterYears.set(release.master, getMaster.get(release.master)?.year ?? null);
  const { release, year } = choose(matches, masterYears, (match) => exact(x, match, ids));
  // Only compilations have it (or "Various"): a link to one says little about the track.
  if (!track.discogs_master_id && (release.compilation || release.artists.some((a) => a.id === 194))) {
    localStats.missed++;
    return null;
  }
  localStats.found++;
  const masterRow = release.master ? getMaster.get(release.master) : null;
  const master = masterRow ? unpack(masterRow.data) : null;
  return {
    discogs_id: release.id,
    discogs_master_id: release.master ?? null,
    discogs_labels: release.labels,
    ...(master && { discogs_genres: master.genres, discogs_styles: master.styles }),
    year,
  };
}
