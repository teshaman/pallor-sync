/**
 * Pallor Sync — compendium sync engine.
 *
 * Every shared document carries flags["pallor-sync"]:
 *   world copy: { id, worldHash, packHash, pack, folderPath, syncedAt, shared }
 *   pack copy:  { id, folderPath, syncedAt, from }
 * `id` is the sync id (the pack document's _id). Change detection is a three-way
 * compare of content hashes: hash(world now) vs worldHash, hash(pack now) vs packHash.
 * A copy that is being written in pieces carries `partial: true` until the last piece is in;
 * a copy that still has it was cut off half-way and is written again, never used as a source.
 */
export const MOD = "pallor-sync";
export const TYPES = ["Item", "Actor", "JournalEntry", "Scene", "RollTable", "Macro", "Playlist"];
const SHARED_PREFIX = "forge-vtt-shared-compendiums-";
/** Journals Familiar writes per world (art galleries etc.) — never shared under Share everything. */
const WORLD_ONLY_PREFIX = "[Familiar]";
/** Documents bigger than this are written in pieces: the server rejects one huge update without an error. */
const CHUNK_BYTES = 150_000;

/** Read one of our flags without getFlag (which requires the module to be active). */
function flagOf(doc, key) { return doc?.flags?.[MOD]?.[key]; }

/* -------------------------------------------- */
/*  Settings helpers                            */
/* -------------------------------------------- */

/** Pack collection ids per document type, from the setting or auto-detected shared packs. */
/** Active Forge shared-compendium modules, the one with the most packs first. */
export function sharedModules() {
  return game.modules.filter(m => m.active && m.id.startsWith(SHARED_PREFIX)).sort((a, b) => (b.packs?.size ?? 0) - (a.packs?.size ?? 0));
}

export function packMap() {
  const saved = game.settings.get(MOD, "packs") ?? {};
  const map = {};
  const mods = sharedModules();
  for (const type of TYPES) {
    if (saved[type] !== undefined) { if (saved[type]) map[type] = saved[type]; continue; }
    for (const mod of mods) {
      const auto = game.packs.find(p => p.metadata.type === type && p.metadata.packageName === mod.id);
      if (auto) { map[type] = auto.collection; break; }
    }
  }
  return map;
}

export function packFor(type) {
  const id = packMap()[type];
  return id ? game.packs.get(id) ?? null : null;
}

export function sharedFolderNames() {
  return (game.settings.get(MOD, "sharedFolders") ?? "").split(",").map(s => s.trim().toLowerCase()).filter(Boolean);
}

function ignoredIds() {
  return new Set(game.settings.get(MOD, "ignored") ?? []);
}

export async function ignore(sid, on = true) {
  const set = ignoredIds();
  on ? set.add(sid) : set.delete(sid);
  await game.settings.set(MOD, "ignored", [...set]);
}

/* -------------------------------------------- */
/*  Hashing                                     */
/* -------------------------------------------- */

const VOLATILE = {
  Scene: ["thumb", "active"],
  Macro: ["author"],
  Playlist: ["playing"]
};

function stripStats(obj) {
  if (Array.isArray(obj)) { for (const v of obj) stripStats(v); return obj; }
  if (obj && typeof obj === "object") {
    delete obj._stats;
    for (const v of Object.values(obj)) stripStats(v);
  }
  return obj;
}

/** Content-only copy of a document's source data: no ids, stats, folder, sort, ownership, sync flags. */
export function normalize(data, type) {
  const d = foundry.utils.deepClone(data);
  delete d._id; delete d.folder; delete d.sort; delete d.ownership;
  stripStats(d);
  if (d.flags) {
    delete d.flags[MOD];
    delete d.flags.exportSource;
    if (d.flags.core) { delete d.flags.core.sourceId; if (!Object.keys(d.flags.core).length) delete d.flags.core; }
  }
  for (const k of VOLATILE[type] ?? []) delete d[k];
  if (type === "Playlist") for (const s of d.sounds ?? []) { delete s.playing; delete s.pausedTime; }
  if (type === "RollTable") for (const r of d.results ?? []) delete r.drawn;
  return canon(d);
}

/**
 * Canonical form for hashing: self-closing HTML tags become plain tags (the compendium copy is
 * re-serialised that way), and empty strings, arrays and objects are dropped (dnd5e fills or omits
 * empty rider lists and "none" fields depending on where the document was written).
 */
function canon(v) {
  if (Array.isArray(v)) return v.map(canon);
  if (v && typeof v === "object") {
    const out = {};
    for (const [k, x] of Object.entries(v)) {
      const c = canon(x);
      if (c === undefined || c === "" || c === "none") continue;
      if (Array.isArray(c) && !c.length) continue;
      if (c && typeof c === "object" && !Array.isArray(c) && !Object.keys(c).length) continue;
      out[k] = c;
    }
    return out;
  }
  if (typeof v === "string") return v.replace(/\s*\/>/g, ">");
  return v;
}

function stableStringify(v) {
  if (v === undefined) return "null";
  if (v === null || typeof v !== "object") return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(stableStringify).join(",")}]`;
  const keys = Object.keys(v).filter(k => v[k] !== undefined).sort();
  return `{${keys.map(k => `${JSON.stringify(k)}:${stableStringify(v[k])}`).join(",")}}`;
}

function fnv1a(str) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
  return h.toString(16).padStart(8, "0");
}

export async function hashOf(doc) {
  const text = stableStringify(normalize(doc.toObject(), doc.documentName));
  if (globalThis.crypto?.subtle) {
    const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
    return [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, "0")).join("").slice(0, 32);
  }
  return fnv1a(text);
}

/** Paths that only exist in this world's own folder — they break in the other world. */
function assetWarnings(doc) {
  const text = JSON.stringify(normalize(doc.toObject(), doc.documentName));
  const hits = new Set();
  for (const m of text.matchAll(/"(worlds\/[^"]+\.[a-z0-9]{2,5})"/gi)) hits.add(m[1]);
  return [...hits].slice(0, 8);
}

/* -------------------------------------------- */
/*  Shared-ness and folders                     */
/* -------------------------------------------- */

export function folderPathOf(doc) {
  const names = [];
  for (let f = doc.folder; f; f = f.folder) names.unshift(f.name);
  return names.join("/");
}

export function inSharedFolder(doc) {
  const names = sharedFolderNames();
  if (!names.length) return false;
  for (let f = doc.folder; f; f = f.folder) if (names.includes(f.name.toLowerCase())) return true;
  return false;
}

function privateFolderNames() {
  return (game.settings.get(MOD, "privateFolders") ?? "").split(",").map(s => s.trim().toLowerCase()).filter(Boolean);
}

function inPrivateFolder(doc) {
  const names = privateFolderNames();
  if (!names.length) return false;
  for (let f = doc.folder; f; f = f.folder) if (names.includes(f.name.toLowerCase())) return true;
  return false;
}

/**
 * Shared = explicitly marked, or inside a Shared folder, or (with the "Share everything" setting, the
 * default) any document that is not excluded, not a player character (unless allowed), not the session
 * log and not inside a Private folder.
 */
export function isShared(doc) {
  const flag = doc.flags?.[MOD];
  if (flag?.excluded || isWorldOnly(doc)) return false;
  if (flag?.id || flag?.shared || inSharedFolder(doc)) return true;
  if (!game.settings.get(MOD, "shareAll")) return false;
  if (doc.documentName === "Actor" && doc.type === "character" && !game.settings.get(MOD, "shareCharacters")) return false;
  if (doc.documentName === "JournalEntry" && (flag?.isLog || isPlayerOwned(doc))) return false;
  return !inPrivateFolder(doc);
}

/** Familiar's per-world journals: never synced, in either direction. */
export function isWorldOnly(doc) {
  return doc.documentName === "JournalEntry" && doc.name.startsWith(WORLD_ONLY_PREFIX);
}

/** A non-GM user has explicit ownership of the document (personal notes, PC journals, skill trees). */
export function isPlayerOwned(doc) {
  const gm = new Set(game.users.filter(u => u.isGM).map(u => u.id));
  return Object.entries(doc.ownership ?? {}).some(([uid, lvl]) => uid !== "default" && !gm.has(uid) && lvl > CONST.DOCUMENT_OWNERSHIP_LEVELS.NONE);
}

async function ensureFolderPath(type, path, pack = null) {
  if (!path) return null;
  let parent = null;
  for (const name of path.split("/")) {
    const folders = pack ? pack.folders.contents : game.folders.filter(f => f.type === type);
    let f = folders.find(x => x.name === name && (x.folder?.id ?? null) === (parent?.id ?? null));
    if (!f) f = await Folder.create({ name, type, folder: parent?.id ?? null }, pack ? { pack: pack.collection } : {});
    parent = f;
  }
  return parent?.id ?? null;
}

/* -------------------------------------------- */
/*  Scan                                        */
/* -------------------------------------------- */

function entry(type, action, reason, extra = {}) {
  return { type, action, reason, warnings: [], ...extra };
}

/**
 * Compare every shared world document with its shared-pack copy.
 * Actions: push, pull, conflict, link, same, available (unlinked shared doc), ignored.
 * @returns {Promise<{entries: object[], packs: object, counts: object, problems: string[]}>}
 */
export async function scan() {
  const entries = [], problems = [];
  const packs = packMap();
  const ignored = ignoredIds();
  for (const type of TYPES) {
    const pack = packs[type] ? game.packs.get(packs[type]) : null;
    const collection = game.collections.get(type);
    const worldShared = collection.filter(isShared);
    if (!pack) {
      if (worldShared.length) problems.push(game.i18n.format("PSYNC.Problem.NoPack", { type, n: worldShared.length }));
      continue;
    }
    if (pack.locked) { problems.push(game.i18n.format("PSYNC.Problem.Locked", { pack: pack.metadata.label })); continue; }
    const packDocs = await pack.getDocuments();
    const byId = new Map(packDocs.map(d => [flagOf(d, "id") ?? d.id, d]));
    const claimed = new Set();
    const nameKey = d => `${d.type ?? ""}|${d.name.trim().toLowerCase()}`;
    const unlinkedByName = new Map();
    for (const d of packDocs) if (!flagOf(d, "id")) unlinkedByName.set(nameKey(d), d);

    for (const doc of worldShared) {
      const flag = doc.flags?.[MOD] ?? {};
      const base = { name: doc.name, worldUuid: doc.uuid, folderPath: folderPathOf(doc), pack: pack.collection };
      const sid = flag.id ?? null;
      const packDoc = sid ? byId.get(sid) : null;
      if (!packDoc) {
        const match = unlinkedByName.get(nameKey(doc));
        if (match && !claimed.has(match.id)) {
          claimed.add(match.id);
          const [hW, hP] = await Promise.all([hashOf(doc), hashOf(match)]);
          const same = hW === hP;
          const e = entry(type, same ? "link" : "conflict", same ? "link-same" : "link-differs",
            { ...base, sid: match.id, packUuid: match.uuid, link: true, choice: "world" });
          e.warnings = assetWarnings(doc);
          entries.push(e);
          continue;
        }
        const e = entry(type, "push", sid ? "missing-in-shared" : "new", { ...base, sid: sid ?? doc.id });
        e.warnings = assetWarnings(doc);
        entries.push(e);
        continue;
      }
      claimed.add(packDoc.id);
      const ext = { ...base, sid, packUuid: packDoc.uuid };
      // A copy cut off in the middle of a large write is incomplete: write it again in the same
      // direction. It must never win a conflict or be pulled into the other world.
      if (flag.partial && flagOf(packDoc, "partial")) {
        problems.push(game.i18n.format("PSYNC.Problem.Partial", { name: doc.name }));
        entries.push(entry(type, "ignored", "partial-both", ext));
        continue;
      }
      if (flag.partial) { entries.push(entry(type, "pull", "retry-pull", ext)); continue; }
      if (flagOf(packDoc, "partial")) {
        if (flagOf(packDoc, "from") === game.world.id) {
          const e = entry(type, "push", "retry-push", ext);
          e.warnings = assetWarnings(doc);
          entries.push(e);
        } else {
          problems.push(game.i18n.format("PSYNC.Problem.Partial", { name: doc.name }));
          entries.push(entry(type, "ignored", "partial-shared", ext));
        }
        continue;
      }
      const [hW, hP] = await Promise.all([hashOf(doc), hashOf(packDoc)]);
      const worldChanged = hW !== flag.worldHash, packChanged = hP !== flag.packHash;
      let e;
      if (!worldChanged && !packChanged) e = entry(type, "same", "same", ext);
      else if (hW === hP) e = entry(type, "same", "touch", ext);
      else if (worldChanged && !packChanged) e = entry(type, "push", "world-changed", ext);
      else if (!worldChanged && packChanged) e = entry(type, "pull", "shared-changed", ext);
      else e = entry(type, "conflict", "both-changed", { ...ext, choice: "world" });
      if (e.action === "push" || e.action === "conflict") e.warnings = assetWarnings(doc);
      entries.push(e);
    }

    // Unshared world documents by name: a shared document arriving from the other world is linked to
    // a same-name local copy instead of being pulled in as a duplicate.
    const worldUnsharedByName = new Map();
    for (const doc of collection) {
      if (flagOf(doc, "id") || flagOf(doc, "excluded") || isWorldOnly(doc) || worldUnsharedByName.has(nameKey(doc))) continue;
      worldUnsharedByName.set(nameKey(doc), doc);
    }
    const worldClaimed = new Set(worldShared.map(d => d.id));

    for (const d of packDocs) {
      if (claimed.has(d.id)) continue;
      const sid = flagOf(d, "id");
      const linked = !!sid;
      const id = sid ?? d.id;
      const base = { name: d.name, sid: id, packUuid: d.uuid, pack: pack.collection, folderPath: flagOf(d, "folderPath") ?? "" };
      // Half-written shared copy (the other world's push was cut off): not a source until it is whole.
      if (flagOf(d, "partial")) { entries.push(entry(type, "ignored", "partial-shared", base)); continue; }
      if (ignored.has(id) || (type === "JournalEntry" && d.name.startsWith(WORLD_ONLY_PREFIX))) {
        entries.push(entry(type, "ignored", linked ? "new-from-shared" : "unlinked", base));
        continue;
      }
      // The sync id already exists here (a copy that lost its flags): link it, never pull a duplicate.
      // A local copy kept out of sharing on purpose stays out.
      const own = linked ? collection.get(sid) : null;
      if (own && !isShared(own)) { entries.push(entry(type, "ignored", "kept-local", base)); continue; }
      if (own && !worldClaimed.has(own.id)) {
        worldClaimed.add(own.id);
        const [hW, hP] = await Promise.all([hashOf(own), hashOf(d)]);
        const same = hW === hP;
        const e = entry(type, same ? "link" : "conflict", same ? "link-same" : "link-differs",
          { ...base, worldUuid: own.uuid, folderPath: folderPathOf(own), link: true, choice: "world" });
        e.warnings = assetWarnings(own);
        entries.push(e);
        continue;
      }
      // Pushed from this world but gone here: it was deleted locally, so do not pull it back automatically.
      if (linked && flagOf(d, "from") === game.world.id) { entries.push(entry(type, "available", "deleted-here", base)); continue; }
      const local = worldUnsharedByName.get(nameKey(d));
      if (local && !worldClaimed.has(local.id)) {
        worldClaimed.add(local.id);
        const [hW, hP] = await Promise.all([hashOf(local), hashOf(d)]);
        const same = hW === hP;
        const e = entry(type, same ? "link" : "conflict", same ? "link-same" : "link-differs",
          { ...base, worldUuid: local.uuid, folderPath: folderPathOf(local), link: true, choice: "world" });
        e.warnings = assetWarnings(local);
        entries.push(e);
        continue;
      }
      entries.push(entry(type, linked ? "pull" : "available", linked ? "new-from-shared" : "unlinked", base));
    }
  }
  const counts = {};
  for (const e of entries) counts[e.action] = (counts[e.action] ?? 0) + 1;
  return { world: game.world.id, scannedAt: Date.now(), packs, entries, counts, problems };
}

/* -------------------------------------------- */
/*  Apply                                       */
/* -------------------------------------------- */

function exportData(doc) {
  const d = stripStats(doc.toObject());
  delete d._id; delete d.folder; delete d.sort; delete d.ownership;
  d.flags ??= {};
  return d;
}

/** Embedded collections that must never be emptied (a v14 scene needs at least one level). */
const KEEP_EMBEDDED = new Set(["Level"]);

/**
 * Take the biggest embedded collections (tokens, walls, items, pages…) out of `data` until the rest
 * is under CHUNK_BYTES. Returns [[embeddedName, records], …] to create afterwards.
 */
function splitEmbedded(type, data) {
  let total = JSON.stringify(data).length;
  if (total <= CHUNK_BYTES) return [];
  const embedded = CONFIG[type].documentClass.metadata.embedded ?? {};
  const fields = Object.entries(embedded)
    .filter(([name, field]) => !KEEP_EMBEDDED.has(name) && Array.isArray(data[field]) && data[field].length)
    .map(([name, field]) => ({ name, field, size: JSON.stringify(data[field]).length }))
    .sort((a, b) => b.size - a.size);
  const out = [];
  for (const { name, field, size } of fields) {
    if (total <= CHUNK_BYTES) break;
    out.push([name, data[field]]);
    data[field] = [];
    total -= size;
  }
  return out;
}

/**
 * Operation option that marks a sync write. Create hooks of other modules are skipped for those
 * writes: a sync copies documents as they are, so Token Mold and the like must not rename tokens,
 * roll their HP or post chat messages for every token of a copied scene.
 */
export const WRITE_OPTION = "pallorSyncWrite";

function isSyncWrite(args) {
  return args.some(a => a && typeof a === "object" && a[WRITE_OPTION] === true);
}

/** Install the hook guard on Hooks.call / Hooks.callAll (every client: create hooks run everywhere). */
export function installHookGuard() {
  const guard = (wrapped, hook, ...args) => {
    if (/^(preCreate|create)[A-Z]/.test(hook) && isSyncWrite(args)) return true;
    return wrapped(hook, ...args);
  };
  if (globalThis.libWrapper) {
    for (const fn of ["call", "callAll"]) libWrapper.register(MOD, `Hooks.${fn}`, guard, "MIXED");
  } else {
    for (const fn of ["call", "callAll"]) {
      const original = Hooks[fn].bind(Hooks);
      Hooks[fn] = (hook, ...args) => guard(original, hook, ...args);
    }
  }
}

/** Create embedded records in batches of at most CHUNK_BYTES each, keeping ids. */
async function createEmbeddedChunked(doc, parts) {
  for (const [name, records] of parts) {
    let batch = [], size = 0;
    const flush = async () => {
      if (!batch.length) return;
      const made = await doc.createEmbeddedDocuments(name, batch, { keepId: true, [WRITE_OPTION]: true });
      if ((made?.length ?? 0) !== batch.length) throw new Error(`${doc.name}: only ${made?.length ?? 0} of ${batch.length} ${name} written`);
      batch = []; size = 0;
    };
    for (const r of records) {
      const s = JSON.stringify(r).length;
      if (batch.length && size + s > CHUNK_BYTES) await flush();
      batch.push(r); size += s;
    }
    await flush();
  }
}

/** Mark `data` as an unfinished write when it goes out in pieces (see `partial` in the header). */
function markPartial(data, parts) {
  if (!parts.length) return;
  data.flags ??= {};
  data.flags[MOD] = { ...(data.flags[MOD] ?? {}), partial: true };
}

async function clearPartial(doc, parts) {
  if (parts.length) await doc.update({ [`flags.${MOD}.partial`]: false }, { [WRITE_OPTION]: true });
}

/** Replace a document's content, in pieces when it is large. Throws when the server drops the write. */
async function replaceDoc(doc, data, type) {
  const parts = splitEmbedded(type, data);
  markPartial(data, parts);
  const res = await doc.update(data, { recursive: false, diff: false, [WRITE_OPTION]: true });
  if (!res) throw new Error(`${doc.name}: the server did not accept the update (document too large or rejected)`);
  await createEmbeddedChunked(doc, parts);
  await clearPartial(doc, parts);
}

/** Create a document, in pieces when it is large. */
async function createDoc(cls, data, options) {
  const parts = splitEmbedded(cls.documentName, data);
  markPartial(data, parts);
  const doc = await cls.create(data, { ...options, [WRITE_OPTION]: true });
  if (!doc) throw new Error(`${data.name}: the server did not accept the new document`);
  await createEmbeddedChunked(doc, parts);
  await clearPartial(doc, parts);
  return doc;
}

async function writeWorldFlags(worldDoc, packDoc, pack) {
  const [worldHash, packHash] = await Promise.all([hashOf(worldDoc), hashOf(packDoc)]);
  await worldDoc.update({ [`flags.${MOD}`]: { id: packDoc.id, worldHash, packHash, pack: pack.collection, folderPath: folderPathOf(worldDoc), syncedAt: Date.now(), shared: true } });
}

async function pushOne(e) {
  const pack = game.packs.get(e.pack);
  const worldDoc = await fromUuid(e.worldUuid);
  if (!worldDoc) throw new Error(`World document missing: ${e.worldUuid}`);
  const cls = CONFIG[e.type].documentClass;
  const data = exportData(worldDoc);
  data.flags[MOD] = { id: e.sid, folderPath: e.folderPath, syncedAt: Date.now(), from: game.world.id };
  data.folder = await ensureFolderPath(e.type, e.folderPath, pack);
  let packDoc = e.packUuid ? await fromUuid(e.packUuid) : await pack.getDocument(e.sid).catch(() => null);
  if (packDoc) {
    delete data.type;
    await replaceDoc(packDoc, data, e.type);
  } else {
    data._id = e.sid;
    packDoc = await createDoc(cls, data, { pack: pack.collection, keepId: true });
  }
  packDoc = await pack.getDocument(packDoc.id);
  await writeWorldFlags(worldDoc, packDoc, pack);
  return { action: "push", type: e.type, name: worldDoc.name, sid: packDoc.id };
}

async function pullOne(e) {
  const pack = game.packs.get(e.pack);
  const packDoc = await fromUuid(e.packUuid);
  if (!packDoc) throw new Error(`Shared document missing: ${e.packUuid}`);
  const cls = CONFIG[e.type].documentClass;
  const collection = game.collections.get(e.type);
  const data = exportData(packDoc);
  const folderPath = flagOf(packDoc, "folderPath") ?? e.folderPath ?? "";
  let worldDoc = e.worldUuid ? await fromUuid(e.worldUuid) : null;
  if (e.type === "Macro") data.author = game.user.id;
  if (e.type === "Scene") data.active = false;
  if (worldDoc) {
    delete data.type;
    data.folder = worldDoc.folder?.id ?? null;
    data.ownership = foundry.utils.deepClone(worldDoc.ownership);
    await replaceDoc(worldDoc, data, e.type);
  } else {
    data.folder = await ensureFolderPath(e.type, folderPath);
    data.ownership = { default: packDoc.ownership?.default ?? CONST.DOCUMENT_OWNERSHIP_LEVELS.NONE };
    const keepId = !collection.has(e.sid);
    if (keepId) data._id = e.sid;
    worldDoc = await createDoc(cls, data, { keepId });
  }
  if (!flagOf(packDoc, "id")) await packDoc.update({ [`flags.${MOD}`]: { id: packDoc.id, folderPath, syncedAt: Date.now(), from: null } });
  await writeWorldFlags(worldDoc, packDoc, pack);
  return { action: "pull", type: e.type, name: worldDoc.name, sid: packDoc.id };
}

async function linkOne(e) {
  const pack = game.packs.get(e.pack);
  const worldDoc = await fromUuid(e.worldUuid);
  const packDoc = await fromUuid(e.packUuid);
  if (!flagOf(packDoc, "id")) await packDoc.update({ [`flags.${MOD}`]: { id: packDoc.id, folderPath: folderPathOf(worldDoc), syncedAt: Date.now(), from: game.world.id } });
  await writeWorldFlags(worldDoc, packDoc, pack);
  return { action: "link", type: e.type, name: worldDoc.name, sid: packDoc.id };
}

/**
 * Apply plan entries. `choices` maps sid -> "world" | "shared" for conflicts.
 * @returns {Promise<{done: object[], errors: object[]}>}
 */
export async function apply(entries, choices = {}) {
  const done = [], errors = [];
  for (const e of entries) {
    try {
      const choice = choices[e.sid] ?? e.choice ?? "world";
      let r;
      if (e.action === "push") r = await pushOne(e);
      else if (e.action === "pull" || e.action === "available") r = await pullOne(e);
      else if (e.action === "link" || e.action === "same") r = await linkOne(e);
      else if (e.action === "conflict") r = choice === "shared" ? await pullOne(e) : await pushOne(e);
      else continue;
      done.push(r);
    } catch (err) {
      console.error(`${MOD} |`, e, err);
      errors.push({ type: e.type, name: e.name, action: e.action, error: err.message });
    }
  }
  return { done, errors };
}

/** Mark a world document as shared (it is pushed on the next sync). */
export async function share(doc) {
  if (isShared(doc)) return false;
  await doc.update({ [`flags.${MOD}.shared`]: true, [`flags.${MOD}.excluded`]: false });
  return true;
}

/** Stop sharing: drop the world flags and optionally delete the shared copy. */
export async function unshare(doc, { deleteShared = false } = {}) {
  const flag = doc.flags?.[MOD];
  if (flag?.id && deleteShared) {
    const pack = game.packs.get(flag.pack) ?? packFor(doc.documentName);
    const packDoc = pack ? await pack.getDocument(flag.id).catch(() => null) : null;
    if (packDoc) await packDoc.delete();
  }
  await doc.update({ [`flags.-=${MOD}`]: null });
  // With "Share everything" on, the document must be remembered as excluded or it is shared again.
  if (game.settings.get(MOD, "shareAll")) await doc.update({ [`flags.${MOD}.excluded`]: true });
  return true;
}

/**
 * Copy every document of one pack into another of the same type, keeping ids and folder paths.
 * Documents whose id already exists in the target are skipped. Used to move a shared compendium.
 */
export async function migratePack(fromId, toId, { deleteSource = false } = {}) {
  const from = game.packs.get(fromId), to = game.packs.get(toId);
  if (!from || !to) throw new Error(`Pack not found: ${!from ? fromId : toId}`);
  if (from.metadata.type !== to.metadata.type) throw new Error(`Types differ: ${from.metadata.type} vs ${to.metadata.type}`);
  if (to.locked) throw new Error(`Target pack is locked: ${to.metadata.label}`);
  const cls = CONFIG[to.metadata.type].documentClass;
  const existing = new Set(to.index.map(i => i._id));
  const pathOf = f => { const n = []; for (let x = f; x; x = x.folder) n.unshift(x.name); return n.join("/"); };
  const docs = await from.getDocuments();
  const created = [], skipped = [], failed = [];
  // Batches of at most CHUNK_BYTES; a document bigger than that alone is created in pieces.
  let batch = [], size = 0, wanted = 0;
  const flush = async () => {
    if (!batch.length) return;
    const names = batch.map(d => d.name);
    try { created.push(...(await cls.createDocuments(batch, { pack: to.collection, keepId: true }) ?? [])); }
    catch (err) { console.error(`${MOD} | migratePack`, names, err); failed.push(...names); }
    batch = []; size = 0;
  };
  for (const doc of docs) {
    if (existing.has(doc.id)) { skipped.push(doc.name); continue; }
    const data = stripStats(doc.toObject());
    data.folder = doc.folder ? await ensureFolderPath(to.metadata.type, pathOf(doc.folder), to) : null;
    wanted++;
    const s = JSON.stringify(data).length;
    if (s > CHUNK_BYTES) {
      try { created.push(await createDoc(cls, data, { pack: to.collection, keepId: true })); }
      catch (err) { console.error(`${MOD} | migratePack`, doc.name, err); failed.push(doc.name); }
      continue;
    }
    if (batch.length && size + s > CHUNK_BYTES) await flush();
    batch.push(data); size += s;
  }
  await flush();
  // Re-point world documents that were linked to the old pack
  const collection = game.collections.get(to.metadata.type);
  const relinked = [];
  for (const doc of collection) {
    if (flagOf(doc, "pack") === from.collection) { await doc.update({ [`flags.${MOD}.pack`]: to.collection }); relinked.push(doc.name); }
  }
  // The source is emptied only when every document arrived.
  if (deleteSource && created.length === wanted) {
    const ids = docs.filter(d => !existing.has(d.id)).map(d => d.id);
    if (ids.length) await cls.deleteDocuments(ids, { pack: from.collection });
  }
  return { created: created.map(d => d.name), skipped, failed, relinked, source: from.collection, target: to.collection };
}

/** Entries that are safe to apply without a GM decision. */
export function autoEntries(plan, { includeAvailable = false } = {}) {
  return plan.entries.filter(e =>
    e.action === "push" || e.action === "pull" || e.action === "link" ||
    (e.action === "same" && e.reason === "touch") ||
    (includeAvailable && e.action === "available"));
}

/** Scan, apply everything except conflicts, return the report. */
export async function syncAll(options = {}) {
  const plan = await scan();
  const result = await apply(autoEntries(plan, options));
  return {
    ...result,
    conflicts: plan.entries.filter(e => e.action === "conflict"),
    available: plan.entries.filter(e => e.action === "available"),
    problems: plan.problems,
    counts: plan.counts
  };
}
