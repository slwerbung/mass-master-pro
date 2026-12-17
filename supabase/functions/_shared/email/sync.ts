// „Abholen": neue Mails aus Posteingang und Gesendet holen, parsen, speichern.
//
// Der Kern kennt weder IMAP noch Supabase direkt, sondern nur die beiden
// Schnittstellen unten. So laesst er sich mit Attrappen testen; `store.ts` und
// `imap.ts` sind die echten Gegenstuecke.
//
// Jede Mail wird einzeln gespeichert und die UID erst danach weitergeschoben:
// bricht ein Lauf ab, macht der naechste an derselben Stelle weiter. Doppelte
// (gleiche Message-ID) fangen die Datenbank-Eindeutigkeit und `insertMessage` ab.

import { isIgnorableAttachment, normalizeSubject, storageKeyName } from "./mail.ts";
import type { ParsedAttachment, ParsedMail } from "./parse.ts";
import type { AttachmentRef } from "./bigMail.ts";
import type { Direction, FolderMap } from "./types.ts";

type SyncKey = "inbox" | "sent" | "junk";

export const SYNC_LIMIT = 15;
/** Nach dieser Zeit hoert ein Lauf auf; der Rest folgt im naechsten (Edge-Limit: 150 s). */
export const SYNC_BUDGET_MS = 100_000;
export const MAX_ATTACHMENT_BYTES = 15 * 1024 * 1024;

export interface AccountRow {
  id: string;
  label: string;
  address: string;
  folder_map: FolderMap;
  inbox_uidvalidity: string | null;
  inbox_last_uid: number | null;
  sent_uidvalidity: string | null;
  sent_last_uid: number | null;
  junk_uidvalidity?: string | null;
  junk_last_uid?: number | null;
  backfill: number;
  /** Wo der letzte Lauf angefangen hat und wie oft schon ohne Fortschritt (siehe STUCK_*). */
  sync_stuck?: StuckMarker | null;
}

/**
 * Bricht ein Lauf hart ab (Speicher/CPU der Edge Function, HTTP 546), bleibt die Markierung stehen. Startet der
 * naechste Lauf an derselben Stelle, zaehlt er hoch: beim 2. Mal nur eine Mail holen, ab dem 3. Mal die Mail
 * ueberspringen (mit Hinweis). Sonst haengt das Postfach an einer einzigen Mail fest.
 */
export interface StuckMarker { key: string; tries: number }
export const STUCK_SINGLE = 2;
export const STUCK_SKIP = 3;

export interface RawFetched {
  uid: number;
  flags: string[];
  source: Uint8Array;
  /** Grosse Mail (nur Kopfzeilen + Text geholt): Anhaenge, die einzeln ueber `SyncImap.fetchPart` kommen. */
  parts?: AttachmentRef[];
}
export interface FetchedFolder {
  state: { uidValidity: string; uidNext: number; exists: number };
  baseline: number;
  messages: RawFetched[];
  more: boolean;
  /** Bei `skipFirst`: UID der uebersprungenen Mail (nicht geholt). */
  skipped?: number | null;
}

export interface SyncImap {
  fetchNew(folder: string, o: { lastUid: number | null; uidValidity: string | null; limit: number; backfill: number; skipFirst?: boolean; slimAll?: boolean }): Promise<FetchedFolder>;
  /** Eine bestimmte Mail schonend holen (Nachholen übersprungener Mails). */
  fetchOne?(folder: string, uid: number): Promise<{ uidValidity: string; message: RawFetched | null }>;
  /** Einen Anhang einer grossen Mail einzeln holen (dekodiert). */
  fetchPart?(folder: string, uid: number, ref: AttachmentRef): Promise<Uint8Array | null>;
}

export interface MessageInsert {
  account_id: string;
  thread_id: string | null;
  folder: string;
  uid: number;
  message_id: string;
  in_reply_to: string | null;
  refs: string[];
  direction: Direction;
  from_addr: string;
  from_name: string;
  to_addrs: string[];
  cc_addrs: string[];
  subject: string;
  sent_at: string | null;
  body_text: string;
  headers: Record<string, string>;
  has_attachments: boolean;
  status: "neu" | "fehler" | "erledigt";
  /** Aus dem Spam-Ordner des Servers: wird nicht verarbeitet, bis jemand "Kein Spam" sagt. */
  spam_suspect?: boolean;
  /** Spam-Verdacht: nie pushen / nie unter "Zu entscheiden" vorlegen. */
  pushed_at?: string | null;
  decided_at?: string | null;
  error?: string | null;
  current_folder: string;
  /** UID im aktuellen Ordner – ohne sie kann der Assistent die Mail nicht verschieben/markieren */
  current_uid: number;
}

export interface SyncStore {
  /** Thread, zu dem eine der Message-IDs gehoert (neueste zuerst gepruefte). */
  findThread(accountId: string, messageIds: string[]): Promise<{ id: string } | null>;
  createThread(row: { account_id: string; root_message_id: string | null; subject_norm: string; last_activity_at: string; answered: boolean }): Promise<{ id: string }>;
  touchThread(id: string, patch: { last_activity_at: string; answered?: boolean }): Promise<void>;
  /** null, wenn die Mail schon bekannt ist (gleiche Message-ID im Postfach). */
  insertMessage(row: MessageInsert): Promise<{ id: string } | null>;
  insertAttachment(row: {
    message_id: string; filename: string; mime: string; size: number; storage_path: string | null; is_ignored: boolean;
  }): Promise<void>;
  uploadAttachment(path: string, bytes: Uint8Array, mime: string): Promise<void>;
  saveCursor(accountId: string, patch: Partial<{
    inbox_uidvalidity: string; inbox_last_uid: number; sent_uidvalidity: string; sent_last_uid: number;
    junk_uidvalidity: string; junk_last_uid: number;
  }>): Promise<void>;
  markStuck(accountId: string, marker: StuckMarker | null): Promise<void>;
}

export interface SyncDeps {
  imap: SyncImap;
  store: SyncStore;
  parse(source: Uint8Array): Promise<ParsedMail>;
}

export interface SyncSummary { fetched: number; stored: number; duplicates: number; errors: number; more: boolean; notes: string[] }

export async function syncAccount(acc: AccountRow, d: SyncDeps, limit = SYNC_LIMIT): Promise<SyncSummary> {
  const sum: SyncSummary = { fetched: 0, stored: 0, duplicates: 0, errors: 0, more: false, notes: [] };
  const fm = acc.folder_map || {};
  const plan: { key: SyncKey; folder: string; direction: Direction }[] = [
    { key: "inbox", folder: fm.inbox || "INBOX", direction: "in" },
  ];
  if (fm.sent) plan.push({ key: "sent", folder: fm.sent, direction: "out" });
  else sum.notes.push("Kein Gesendet-Ordner bekannt – ausgehende Mails werden nicht erfasst (Verbindung testen).");

  // Spam-Ordner des Servers: nur lesen, Mails sind "Spam-Verdacht" (siehe storeOne).
  if (fm.junk) plan.push({ key: "junk", folder: fm.junk, direction: "in" });

  let stuck = false;
  // finally laeuft bei normalen Fehlern (Netz, Server) – nur ein harter Abbruch laesst die Markierung stehen.
  try {
    for (const p of plan) await syncFolder(p);
  } finally {
    if (stuck) await d.store.markStuck(acc.id, null);
  }
  return sum;

  async function syncFolder(p: { key: SyncKey; folder: string; direction: Direction }) {
    const room = limit - sum.fetched;
    if (room <= 0) { sum.more = true; return; }
    const lastUid = acc[`${p.key}_last_uid`] ?? null;
    const validity = acc[`${p.key}_uidvalidity`] ?? null;
    const key = `${p.folder}#${validity ?? "-"}#${lastUid ?? "-"}`;
    const tries = acc.sync_stuck?.key === key ? acc.sync_stuck.tries + 1 : 1;
    await d.store.markStuck(acc.id, { key, tries });
    stuck = true;
    if (tries >= STUCK_SKIP && lastUid != null) {
      const res = await d.imap.fetchNew(p.folder, { lastUid, uidValidity: validity, limit: 1, backfill: acc.backfill, skipFirst: true });
      if (res.skipped != null && res.state.uidValidity === validity) {
        await d.store.saveCursor(acc.id, { [`${p.key}_last_uid`]: res.skipped });
        sum.errors++;
        sum.notes.push(`Mail UID ${res.skipped} in ${p.folder} übersprungen – der Abruf ist daran ${tries - 1}× abgebrochen (im Mailprogramm ansehen)`);
        sum.more = true;
      }
      return;
    }
    // 2. Versuch nach einem Abbruch: nur eine Mail und ohne mailparser (Kopfzeilen + Text, Anhänge einzeln).
    const retry = tries >= STUCK_SINGLE;
    const res = await d.imap.fetchNew(p.folder, { lastUid, uidValidity: validity, limit: retry ? 1 : room, backfill: acc.backfill, slimAll: retry });
    sum.fetched += res.messages.length;
    sum.more = sum.more || res.more;

    let cursor = (validity != null && validity !== res.state.uidValidity) ? null : lastUid;
    if (cursor == null && !res.messages.length) cursor = res.baseline;

    const t0 = Date.now();
    for (const raw of res.messages) {
      if (Date.now() - t0 > SYNC_BUDGET_MS) { sum.more = true; break; }
      try {
        const r = await storeOne(acc, p.folder, p.direction, raw, res.state.uidValidity, d, p.key === "junk");
        if (r === "stored") sum.stored++; else sum.duplicates++;
      } catch (e) {
        // Eine kaputte Mail darf den Lauf nicht anhalten – sie wird als Fehler vermerkt.
        sum.errors++;
        sum.notes.push(`UID ${raw.uid} in ${p.folder}: ${(e as Error).message}`.slice(0, 200));
      }
      cursor = Math.max(cursor ?? 0, raw.uid);
      // Fortschritt sofort sichern: bricht der Lauf ab, geht nichts verloren.
      await d.store.saveCursor(acc.id, { [`${p.key}_uidvalidity`]: res.state.uidValidity, [`${p.key}_last_uid`]: cursor });
    }
    await d.store.saveCursor(acc.id, { [`${p.key}_uidvalidity`]: res.state.uidValidity, ...(cursor != null ? { [`${p.key}_last_uid`]: cursor } : {}) });
  }
}

/**
 * Eine übersprungene Mail nachholen (schonend). Der Cursor bleibt unverändert; doppelte fängt die Message-ID ab.
 */
export async function importOne(acc: AccountRow, d: SyncDeps, key: "inbox" | "sent", uid: number): Promise<"stored" | "duplicate" | "missing"> {
  const fm = acc.folder_map || {};
  const folder = key === "inbox" ? fm.inbox || "INBOX" : fm.sent;
  if (!folder) throw new Error("Kein Gesendet-Ordner bekannt.");
  if (!d.imap.fetchOne) throw new Error("Nachholen nicht möglich.");
  const r = await d.imap.fetchOne(folder, uid);
  if (!r.message) return "missing";
  return await storeOne(acc, folder, key === "inbox" ? "in" : "out", r.message, r.uidValidity, d);
}

async function storeOne(
  acc: AccountRow, folder: string, direction: Direction, raw: RawFetched, uidValidity: string, d: SyncDeps, spam = false,
): Promise<"stored" | "duplicate"> {
  const m = await d.parse(raw.source);
  const messageId = m.messageId ?? `<synthetic.${folder}.${uidValidity}.${raw.uid}@${acc.address}>`;
  const when = m.sentAt ?? new Date().toISOString();

  // Thread: ueber In-Reply-To/References (neueste zuerst).
  const ids = [...m.refs].reverse();
  let thread = ids.length ? await d.store.findThread(acc.id, ids) : null;
  if (!thread) {
    thread = await d.store.createThread({
      account_id: acc.id,
      root_message_id: m.refs[0] ?? messageId,
      subject_norm: normalizeSubject(m.subject),
      last_activity_at: when,
      answered: direction === "out",
    });
  } else {
    await d.store.touchThread(thread.id, { last_activity_at: when, ...(direction === "out" ? { answered: true } : {}) });
  }

  const row = await d.store.insertMessage({
    account_id: acc.id,
    thread_id: thread.id,
    folder,
    uid: raw.uid,
    message_id: messageId,
    in_reply_to: m.inReplyTo,
    refs: m.refs,
    direction,
    from_addr: m.fromAddr,
    from_name: m.fromName,
    to_addrs: m.to,
    cc_addrs: m.cc,
    subject: m.subject,
    sent_at: m.sentAt,
    body_text: m.body,
    headers: m.headers,
    has_attachments: m.attachments.length > 0 || !!raw.parts?.length,
    // Spam-Verdacht: nicht verarbeiten (status erledigt = nicht in der KI-Warteschlange), nicht pushen, nicht vorlegen.
    status: spam ? "erledigt" : "neu",
    ...(spam ? { spam_suspect: true, pushed_at: new Date().toISOString(), decided_at: new Date().toISOString() } : {}),
    current_folder: folder,
    current_uid: raw.uid,
  });
  if (!row) return "duplicate";

  let n = 0;
  const failed: string[] = [];
  const saveAttachment = async (a: ParsedAttachment) => {
    // Ausgeblendet heisst nur „nicht in der Liste“ – gespeichert wird jede Datei, damit man sie spaeter noch bekommt.
    const ignored = isIgnorableAttachment(a);
    let path: string | null = null;
    if (a.content && a.size <= MAX_ATTACHMENT_BYTES) {
      path = `${acc.id}/${row.id}/${n}-${storageKeyName(a.filename)}`;
      try {
        await d.store.uploadAttachment(path, a.content, a.mime);
      } catch (e) {
        // Ein Anhang, der sich nicht speichern laesst, darf die uebrigen nicht mitreissen: Zeile ohne Datei, Fehler melden.
        path = null;
        failed.push(`${a.filename}: ${(e as Error).message}`);
      }
    }
    await d.store.insertAttachment({
      message_id: row.id, filename: a.filename, mime: a.mime, size: a.size, storage_path: path, is_ignored: ignored,
    });
  };
  for (const a of m.attachments) {
    n++;
    await saveAttachment(a);
  }
  // Grosse Mail: die Anhaenge einzeln holen (die schlanke Quelle hat keine). Einer nach dem anderen, damit nie mehr
  // als ein Anhang im Speicher liegt. Scheitert einer, bleibt seine Zeile ohne Datei – „Anhänge neu laden“ holt sie.
  for (const ref of raw.parts ?? []) {
    n++;
    let content: Uint8Array | null = null;
    if (ref.size <= MAX_ATTACHMENT_BYTES && d.imap.fetchPart) {
      try {
        content = await d.imap.fetchPart(folder, raw.uid, ref);
      } catch (e) {
        failed.push(`${ref.filename}: ${(e as Error).message}`);
      }
    }
    await saveAttachment({ filename: ref.filename, mime: ref.mime, size: content?.length ?? ref.size, inline: ref.inline, content });
  }
  if (failed.length) throw new Error(`Anhang nicht gespeichert – ${failed.join(" | ")}`);
  return "stored";
}
