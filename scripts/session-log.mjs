/**
 * Pallor Sync — session recorder.
 *
 * The active GM client records what happens at the table into a JournalEntry
 * "Pallor Session Log": one text page per session. Each page carries
 *   flags["pallor-sync"].session = { id, name, started, ended, world, users, exported, part? }
 *   flags["pallor-sync"].events  = [{ t, kind, text, data? }, ...]
 * and its text is a readable rendering of the same events. Events are buffered and
 * flushed every few seconds, on "end session" and on page unload.
 *
 * A long session continues on further pages (same session id, part 2, 3, ...) so that no single
 * page update gets near the size the server drops. Lists and exports join the parts again.
 * The events stay in both the flag (the export needs kind and data) and the page text (the
 * readable view); the page size limit keeps that double copy small.
 */
import { MOD } from "./sync.mjs";

/** Read one of our flags without getFlag (works before the module is active). */
function flagOf(doc, key) { return doc?.flags?.[MOD]?.[key]; }

const LOG_NAME = "Pallor Session Log";
const FLUSH_MS = 8000;
/** One page update stays under this many bytes (the server drops updates of about 150 KB without an error). */
const PAGE_BYTES = 100_000;
const WATCH = {
  hp: "system.attributes.hp.value",
  temp: "system.attributes.hp.temp",
  xp: "system.details.xp.value",
  level: "system.details.level",
  exhaustion: "system.attributes.exhaustion",
  gp: "system.currency.gp", sp: "system.currency.sp", cp: "system.currency.cp", pp: "system.currency.pp", ep: "system.currency.ep"
};

let buffer = [];
let timer = null;
let pageId = null;
let flushing = Promise.resolve();
let flushWarned = false;
const actorCache = new Map();
const qtyCache = new Map();
const journalDebounce = new Map();
let lastScene = null;

function enabled() {
  return game.settings.get(MOD, "logEnabled") && game.user.isGM && (game.users.activeGM?.id ?? game.user.id) === game.user.id;
}

function stripHtml(html) {
  const div = document.createElement("div");
  div.innerHTML = html ?? "";
  return div.textContent.replace(/\s+/g, " ").trim();
}

function actorName(actor) {
  return actor?.name ?? "?";
}

function snapshotActor(actor) {
  const s = {};
  for (const [k, path] of Object.entries(WATCH)) s[k] = foundry.utils.getProperty(actor, path);
  actorCache.set(actor.id, s);
  for (const item of actor.items ?? []) if (item.system?.quantity !== undefined) qtyCache.set(item.uuid, item.system.quantity);
  return s;
}

/* -------------------------------------------- */
/*  Storage                                     */
/* -------------------------------------------- */

async function logEntry() {
  let entry = game.journal.find(j => flagOf(j, "isLog"));
  if (!entry) {
    entry = await JournalEntry.create({
      name: LOG_NAME,
      ownership: { default: CONST.DOCUMENT_OWNERSHIP_LEVELS.NONE },
      flags: { [MOD]: { isLog: true } }
    });
  }
  return entry;
}

function currentPage() {
  if (!pageId) return null;
  const entry = game.journal.find(j => flagOf(j, "isLog"));
  return entry?.pages.get(pageId) ?? null;
}

function partOf(page) { return flagOf(page, "session")?.part ?? 1; }

/** Every page of the session this page belongs to, in order. */
function sessionPages(page) {
  const sid = flagOf(page, "session")?.id;
  const pages = sid ? page.parent?.pages.filter(p => flagOf(p, "session")?.id === sid) : null;
  return pages?.length ? pages.sort((a, b) => partOf(a) - partOf(b)) : [page];
}

function sessionEvents(page) {
  return sessionPages(page).flatMap(p => flagOf(p, "events") ?? []);
}

function isCurrent(page) {
  return !!pageId && sessionPages(page).some(p => p.id === pageId);
}

function renderHtml(session, events) {
  const fmt = t => new Date(t).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  const rows = events.map(e => `<li><code>${fmt(e.t)}</code> <em>${e.kind}</em> — ${foundry.utils.escapeHTML(e.text)}</li>`).join("");
  const part = session.part > 1 ? ` (part ${session.part})` : "";
  const meta = `<p><strong>${foundry.utils.escapeHTML(session.name)}${part}</strong><br>Started ${new Date(session.started).toLocaleString()}${session.ended ? `<br>Ended ${new Date(session.ended).toLocaleString()}` : ""}<br>World: ${session.world} · Players: ${(session.users ?? []).join(", ") || "—"} · Events: ${events.length}</p>`;
  return `${meta}<ol class="pallor-log">${rows}</ol>`;
}

function updateFor(session, events) {
  return { "text.content": renderHtml(session, events), [`flags.${MOD}.events`]: events };
}

function bytesOf(update) {
  return new TextEncoder().encode(JSON.stringify(update)).length;
}

/** Continue the session on a new page. */
async function nextPage(page) {
  const session = { ...(flagOf(page, "session") ?? {}), part: partOf(page) + 1 };
  const [made] = await page.parent.createEmbeddedDocuments("JournalEntryPage", [{
    name: `${session.name} (${session.part})`, type: "text", text: { content: renderHtml(session, []), format: CONST.JOURNAL_ENTRY_PAGE_FORMATS.HTML },
    flags: { [MOD]: { session, events: [] } }
  }]);
  if (!made) throw new Error("the server did not accept a new session page");
  pageId = made.id;
  await game.settings.set(MOD, "currentSession", made.id);
  return made;
}

/**
 * Write the buffered events to the current page. Events leave the buffer only after the page
 * holds them, so a write the server drops is tried again and nothing is lost.
 */
async function writeBuffer() {
  while (buffer.length) {
    const page = currentPage();
    if (!page) return;
    const stored = flagOf(page, "events") ?? [];
    const session = flagOf(page, "session") ?? {};
    // As many buffered events as fit on this page; a full page hands over to a new one.
    let take = buffer.length;
    while (take > 1 && bytesOf(updateFor(session, [...stored, ...buffer.slice(0, take)])) > PAGE_BYTES) take = Math.ceil(take / 2);
    if (stored.length && bytesOf(updateFor(session, [...stored, ...buffer.slice(0, take)])) > PAGE_BYTES) {
      await nextPage(page);
      continue;
    }
    const events = [...stored, ...buffer.slice(0, take)];
    await page.update(updateFor(session, events));
    if ((flagOf(page, "events") ?? []).length < events.length) throw new Error("the server did not accept the update (page too large or rejected)");
    buffer.splice(0, take);
  }
}

/** Flushes run one after another: a second one never starts from a page the first is still writing. */
function flush() {
  const run = async () => {
    if (!buffer.length) return;
    try {
      await writeBuffer();
      flushWarned = false;
    } catch (err) {
      console.error(`${MOD} | session log flush failed, ${buffer.length} event(s) kept for the next try`, err);
      if (!flushWarned) { flushWarned = true; ui.notifications?.warn(`Pallor Sync: the session log could not be saved (${err.message}). It will keep trying.`); }
      schedule();
    }
  };
  flushing = flushing.then(run, run);
  return flushing;
}

function schedule() {
  if (timer) return;
  timer = setTimeout(() => { timer = null; flush(); }, FLUSH_MS);
}

/* -------------------------------------------- */
/*  Public session API                          */
/* -------------------------------------------- */

export function record(kind, text, data) {
  if (!pageId || !enabled()) return;
  const e = { t: Date.now(), kind, text: String(text).slice(0, 2000) };
  if (data !== undefined) e.data = data;
  buffer.push(e);
  schedule();
}

export async function startSession(name) {
  if (!game.user.isGM) throw new Error("GM only");
  await flush();
  const entry = await logEntry();
  const started = Date.now();
  const session = {
    id: foundry.utils.randomID(),
    name: name || `Session ${new Date(started).toISOString().slice(0, 10)}`,
    started, ended: null, world: game.world.id,
    users: game.users.filter(u => u.active && !u.isGM).map(u => u.name),
    exported: false
  };
  const [page] = await entry.createEmbeddedDocuments("JournalEntryPage", [{
    name: session.name, type: "text", text: { content: renderHtml(session, []), format: CONST.JOURNAL_ENTRY_PAGE_FORMATS.HTML },
    flags: { [MOD]: { session, events: [] } }
  }]);
  pageId = page.id;
  await game.settings.set(MOD, "currentSession", page.id);
  record("session", `Session started: ${session.name}`);
  await flush();
  return sessionInfo(page);
}

export async function endSession() {
  const page = currentPage();
  if (!page) return null;
  record("session", "Session ended");
  await flush();
  const ended = Date.now();
  const users = [...new Set([...(flagOf(page, "session")?.users ?? []), ...game.users.filter(u => u.active && !u.isGM).map(u => u.name)])];
  const pages = sessionPages(page);
  for (const p of pages) {
    const session = { ...(flagOf(p, "session") ?? {}), ended, users };
    await p.update({ [`flags.${MOD}.session`]: session, "text.content": renderHtml(session, flagOf(p, "events") ?? []) });
  }
  // Events the log could not save stay in the export below; they are dropped with the page id.
  const data = exportSession(page.id);
  pageId = null;
  buffer = [];
  await game.settings.set(MOD, "currentSession", "");
  return data;
}

export function note(text) {
  record("note", text);
  return true;
}

function sessionInfo(page) {
  const pages = sessionPages(page);
  const { part, ...s } = flagOf(pages[0], "session") ?? {};
  return { ...s, pageId: pages[0].id, uuid: pages[0].uuid, pages: pages.length, events: sessionEvents(page).length + (isCurrent(page) ? buffer.length : 0) };
}

export function currentSession() {
  const page = currentPage();
  return page ? sessionInfo(page) : null;
}

export function listSessions() {
  const entry = game.journal.find(j => flagOf(j, "isLog"));
  if (!entry) return [];
  const first = new Map();
  for (const p of entry.pages.filter(p => flagOf(p, "session"))) {
    const key = flagOf(p, "session").id ?? p.id;
    if (!first.has(key) || partOf(p) < partOf(first.get(key))) first.set(key, p);
  }
  return [...first.values()].map(sessionInfo).sort((a, b) => b.started - a.started);
}

function findPage(idOrName) {
  const entry = game.journal.find(j => flagOf(j, "isLog"));
  if (!entry) return null;
  if (!idOrName) return currentPage() ?? entry.pages.filter(p => flagOf(p, "session")).sort((a, b) => flagOf(b, "session").started - flagOf(a, "session").started)[0] ?? null;
  return entry.pages.get(idOrName) ?? entry.pages.find(p => flagOf(p, "session")?.id === idOrName || p.name === idOrName) ?? null;
}

/** Everything about one session, with a Markdown rendering ready for the vault. */
export function exportSession(idOrName) {
  const page = findPage(idOrName);
  if (!page) return null;
  const pages = sessionPages(page);
  const { part, ...session } = flagOf(pages[0], "session") ?? {};
  const events = [...sessionEvents(page), ...(isCurrent(page) ? buffer : [])];
  return { ...session, pageId: pages[0].id, uuid: pages[0].uuid, pages: pages.length, events, markdown: toMarkdown(session, events), summary: summarize(events) };
}

export async function markExported(idOrName, exported = true) {
  const page = findPage(idOrName);
  if (!page) return false;
  for (const p of sessionPages(page)) await p.update({ [`flags.${MOD}.session.exported`]: exported });
  return true;
}

function summarize(events) {
  const by = kind => events.filter(e => e.kind === kind);
  return {
    events: events.length,
    chat: by("chat").length, rolls: by("roll").length, notes: by("note").map(e => e.text),
    combats: by("combat-start").length,
    itemsGained: by("item-add").map(e => e.text), itemsLost: by("item-remove").map(e => e.text),
    levelUps: by("level").map(e => e.text), xp: by("xp").map(e => e.text),
    scenes: [...new Set(by("scene").map(e => e.data?.name ?? e.text))],
    defeated: by("defeated").map(e => e.text)
  };
}

function toMarkdown(session, events) {
  const fmt = t => new Date(t).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  const dur = session.ended ? Math.round((session.ended - session.started) / 60000) : null;
  const lines = [
    `# ${session.name}`, "",
    `- World: ${session.world}`,
    `- Started: ${new Date(session.started).toLocaleString()}`,
    session.ended ? `- Ended: ${new Date(session.ended).toLocaleString()} (${dur} min)` : "- Still running",
    `- Players present: ${(session.users ?? []).join(", ") || "—"}`,
    `- Events: ${events.length}`, ""
  ];
  const s = summarize(events);
  if (s.notes.length) lines.push("## GM notes", ...s.notes.map(n => `- ${n}`), "");
  if (s.scenes.length) lines.push("## Scenes", ...s.scenes.map(n => `- ${n}`), "");
  if (s.itemsGained.length || s.itemsLost.length) lines.push("## Loot & losses", ...s.itemsGained.map(n => `- + ${n}`), ...s.itemsLost.map(n => `- − ${n}`), "");
  if (s.levelUps.length || s.xp.length) lines.push("## XP & levels", ...[...s.xp, ...s.levelUps].map(n => `- ${n}`), "");
  if (s.defeated.length) lines.push("## Defeated", ...s.defeated.map(n => `- ${n}`), "");
  lines.push("## Timeline", ...events.map(e => `- ${fmt(e.t)} [${e.kind}] ${e.text}`), "");
  return lines.join("\n");
}

/* -------------------------------------------- */
/*  Hooks                                       */
/* -------------------------------------------- */

export function installRecorder() {
  Hooks.once("ready", async () => {
    if (!game.user.isGM) return;
    // Only the active GM records, so only that client may start a session (a second GM login must not open a second page).
    const activeGM = (game.users.activeGM?.id ?? game.user.id) === game.user.id;
    for (const a of game.actors) snapshotActor(a);
    lastScene = canvas?.scene?.id ?? null;
    const saved = game.settings.get(MOD, "currentSession");
    const entry = game.journal.find(j => flagOf(j, "isLog"));
    if (saved && entry?.pages.get(saved)) pageId = saved;
    else if (activeGM && game.settings.get(MOD, "logEnabled") && game.settings.get(MOD, "autoStartSession")) await startSession();
    window.addEventListener("beforeunload", () => { flush(); });
  });

  Hooks.on("chatMessage", (log, message) => {
    if (!game.user.isGM || !pageId) return true;
    if (message.startsWith("!note ") && !enabled()) { ui.notifications.warn("Pallor Sync: note not saved. Only the active GM's browser records, and the recorder must be on."); return false; }
    if (message.startsWith("!note ")) { note(message.slice(6).trim()); ui.notifications.info(game.i18n.localize("PSYNC.Notify.NoteSaved")); return false; }
    return true;
  });

  Hooks.on("createChatMessage", msg => {
    if (!enabled() || !pageId) return;
    const who = msg.alias ?? msg.speaker?.alias ?? msg.author?.name ?? "?";
    const whisper = msg.whisper?.length ? " (whisper)" : "";
    if (msg.isRoll && msg.rolls?.length) {
      const rolls = msg.rolls.map(r => `${r.formula} = ${r.total}`).join("; ");
      record("roll", `${who}${whisper}: ${stripHtml(msg.flavor) || "roll"} → ${rolls}`, { formula: msg.rolls.map(r => r.formula), total: msg.rolls.map(r => r.total) });
    } else {
      const text = stripHtml(msg.content);
      if (text) record("chat", `${who}${whisper}: ${text}`);
    }
  });

  Hooks.on("updateActor", (actor, changes) => {
    if (!enabled() || !pageId || actor.pack) return;
    const prev = actorCache.get(actor.id) ?? snapshotActor(actor);
    const flat = foundry.utils.flattenObject(changes);
    const now = snapshotActor(actor);
    const name = actorName(actor);
    if ((flat[WATCH.hp] !== undefined || flat[WATCH.temp] !== undefined) && (prev.hp !== now.hp || prev.temp !== now.temp)) {
      const max = foundry.utils.getProperty(actor, "system.attributes.hp.max");
      record("hp", `${name}: HP ${prev.hp ?? "?"} → ${now.hp ?? "?"}${max ? `/${max}` : ""}${now.temp ? ` (+${now.temp} temp)` : ""}`, { from: prev.hp, to: now.hp });
    }
    if (flat[WATCH.xp] !== undefined && prev.xp !== now.xp) record("xp", `${name}: XP ${prev.xp ?? 0} → ${now.xp}`);
    if (flat[WATCH.level] !== undefined && prev.level !== now.level) record("level", `${name}: level ${prev.level} → ${now.level}`);
    if (flat[WATCH.exhaustion] !== undefined && prev.exhaustion !== now.exhaustion) record("condition", `${name}: exhaustion ${prev.exhaustion ?? 0} → ${now.exhaustion}`);
    const coins = ["pp", "gp", "ep", "sp", "cp"].filter(c => flat[WATCH[c]] !== undefined && prev[c] !== now[c]);
    if (coins.length) record("currency", `${name}: ${coins.map(c => `${c} ${prev[c] ?? 0} → ${now[c]}`).join(", ")}`);
    if (changes.name && changes.name !== prev.name) record("actor", `Actor renamed: ${changes.name}`);
  });

  const itemOwner = item => item.parent instanceof Actor ? item.parent : null;
  Hooks.on("createItem", item => {
    if (!enabled() || !pageId || item.pack) return;
    const owner = itemOwner(item);
    if (item.system?.quantity !== undefined) qtyCache.set(item.uuid, item.system.quantity);
    if (owner) record("item-add", `${actorName(owner)} gained ${item.name}${item.system?.quantity > 1 ? ` ×${item.system.quantity}` : ""}`, { actor: owner.name, item: item.name, type: item.type });
    else record("created", `Item created: ${item.name} (${item.type})`);
  });
  Hooks.on("deleteItem", item => {
    if (!enabled() || !pageId || item.pack) return;
    const owner = itemOwner(item);
    qtyCache.delete(item.uuid);
    if (owner) record("item-remove", `${actorName(owner)} lost ${item.name}`, { actor: owner.name, item: item.name, type: item.type });
  });
  Hooks.on("updateItem", (item, changes) => {
    if (!enabled() || !pageId || item.pack) return;
    const owner = itemOwner(item);
    const q = foundry.utils.getProperty(changes, "system.quantity");
    if (owner && q !== undefined) {
      const prev = qtyCache.get(item.uuid);
      qtyCache.set(item.uuid, q);
      if (prev !== undefined && prev !== q) record("item-qty", `${actorName(owner)}: ${item.name} ×${prev} → ×${q}`);
    }
    const eq = foundry.utils.getProperty(changes, "system.equipped");
    if (owner && eq !== undefined) record("equip", `${actorName(owner)} ${eq ? "equipped" : "unequipped"} ${item.name}`);
    const att = foundry.utils.getProperty(changes, "system.attunement");
    if (owner && att !== undefined) record("equip", `${actorName(owner)} attunement of ${item.name}: ${att || "none"}`);
  });

  Hooks.on("createActiveEffect", effect => {
    if (!enabled() || !pageId || !(effect.parent instanceof Actor)) return;
    record("effect-add", `${actorName(effect.parent)}: +${effect.name}`);
  });
  Hooks.on("deleteActiveEffect", effect => {
    if (!enabled() || !pageId || !(effect.parent instanceof Actor)) return;
    record("effect-remove", `${actorName(effect.parent)}: −${effect.name}`);
  });

  Hooks.on("combatStart", combat => {
    if (!enabled() || !pageId) return;
    record("combat-start", `Combat started (${combat.combatants.map(c => c.name).join(", ")})`, { scene: combat.scene?.name });
  });
  Hooks.on("combatRound", (combat, update) => {
    if (!enabled() || !pageId) return;
    record("round", `Round ${update.round ?? combat.round}`);
  });
  Hooks.on("deleteCombat", combat => {
    if (!enabled() || !pageId) return;
    record("combat-end", `Combat ended after ${combat.round ?? 0} round(s)`);
  });
  Hooks.on("updateCombatant", (combatant, changes) => {
    if (!enabled() || !pageId || changes.defeated === undefined) return;
    if (changes.defeated) record("defeated", `${combatant.name} defeated`);
  });

  Hooks.on("canvasReady", cv => {
    if (!enabled() || !pageId) return;
    const scene = cv?.scene;
    if (!scene || scene.id === lastScene) return;
    lastScene = scene.id;
    record("scene", `Scene: ${scene.name}`, { name: scene.name, id: scene.id });
  });

  Hooks.on("updateWorldTime", (worldTime, delta) => {
    if (!enabled() || !pageId || Math.abs(delta) < 60) return;
    const h = Math.round(delta / 360) / 10;
    record("time", `World time ${delta > 0 ? "advanced" : "rewound"} ${Math.abs(h)} h`, { delta });
  });

  const journalEdit = (entryName, pageName) => {
    const key = `${entryName}/${pageName ?? ""}`;
    const last = journalDebounce.get(key) ?? 0;
    if (Date.now() - last < 60000) return;
    journalDebounce.set(key, Date.now());
    record("journal", `Journal edited: ${entryName}${pageName ? ` / ${pageName}` : ""}`);
  };
  Hooks.on("updateJournalEntryPage", (page, changes) => {
    if (!enabled() || !pageId || page.pack || flagOf(page.parent, "isLog")) return;
    if (changes.text || changes.name) journalEdit(page.parent?.name ?? "?", page.name);
  });
  Hooks.on("createJournalEntry", entry => {
    if (!enabled() || !pageId || entry.pack || flagOf(entry, "isLog")) return;
    record("created", `Journal created: ${entry.name}`);
  });
  Hooks.on("createScene", scene => { if (enabled() && pageId && !scene.pack) record("created", `Scene created: ${scene.name}`); });
  Hooks.on("createActor", actor => { if (enabled() && pageId && !actor.pack) { snapshotActor(actor); record("created", `Actor created: ${actor.name} (${actor.type})`); } });
  Hooks.on("deleteActor", actor => { if (enabled() && pageId && !actor.pack) record("deleted", `Actor deleted: ${actor.name}`); });
}

export const session = { start: startSession, end: endSession, note, current: currentSession, list: listSessions, export: exportSession, markExported, flush };
