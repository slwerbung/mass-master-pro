// Postfach-Aktionen der Mail-App, die IMAP brauchen:
//
//   { action: "body", id, refresh? }   HTML-Ansicht einer Mail (aus dem Postfach, zwischengespeichert in body_html)
//   { action: "trash", ids }           in den Papierkorb des Postfachs VERSCHIEBEN (nie endgueltig loeschen)
//   { action: "restore", ids }         aus dem Papierkorb zurueck in den Posteingang
//   { action: "not_spam", ids }        „Kein Spam": aus dem Spam-Ordner des Servers in den Posteingang, danach normal verarbeitet
//   { action: "attachments_reload", id }  Anhaenge, die beim Abholen nicht gespeichert wurden, aus dem Postfach nachladen
//
// Mit Sitzung der Mail-App (eigene Postfaecher); `attachments_reload` auch per Cron-Secret (Betrieb/Wartung). Antwort immer HTTP 200 mit { ok, data | error }.

import { createClient } from "@supabase/supabase-js";
import { fail, isCronCall, ok, preflight, readJson, requireMailUser } from "../_shared/email/http.ts";
import { assertMessages } from "../_shared/email/access.ts";
import { accountPassword } from "../_shared/email/config.ts";
import { fetchDisplay, fetchPart, fetchSource, fetchStructure, findUidByMessageId, moveMessage, withImap } from "../_shared/email/imap.ts";
import { attachmentRefs, SLIM_MAIL_BYTES } from "../_shared/email/bigMail.ts";
import type { ParsedAttachment } from "../_shared/email/parse.ts";
import { parseRaw } from "../_shared/email/parseRaw.ts";
import { syncStore } from "../_shared/email/store.ts";
import { MAX_ATTACHMENT_BYTES } from "../_shared/email/sync.ts";
import { isIgnorableAttachment, storageKeyName } from "../_shared/email/mail.ts";

import { mailHtml, MAX_CACHE_CHARS } from "../_shared/email/mailHtml.ts";

const MAX_IDS = 100;
const COLS = "id, account_id, message_id, folder, uid, current_folder, current_uid, trashed_at, body_html, body_text, spam_suspect";

async function account(sb: any, id: string) {
  const { data } = await sb.from("email_accounts").select("*").eq("id", id).maybeSingle();
  if (!data) throw new Error("Postfach nicht gefunden.");
  return { acc: data, creds: { host: data.imap_host, port: data.imap_port, user: data.username, pass: await accountPassword(data) } };
}

/** Wo liegt die Mail gerade? Suche per Message-ID – eine gespeicherte UID kann nach Verschieben in Thunderbird veraltet sein. */
async function locate(client: any, m: any, extra: string[] = []): Promise<{ folder: string; uid: number } | null> {
  const folders = [...new Set([m.current_folder, m.folder, ...extra].filter(Boolean))] as string[];
  for (const f of folders) {
    const uid = await findUidByMessageId(client, f, m.message_id).catch(() => null);
    if (uid != null) return { folder: f, uid };
  }
  return null;
}

const handlers: Record<string, (sb: any, body: any) => Promise<unknown>> = {
  async body(sb, body) {
    const { data: m } = await sb.from("email_messages").select(COLS).eq("id", String(body.id || "")).maybeSingle();
    if (!m) throw new Error("Mail nicht gefunden.");
    if (m.body_html && !body.refresh) return { html: m.body_html, kind: "html", source: "cache" };
    try {
      const { acc, creds } = await account(sb, m.account_id);
      const fm = acc.folder_map || {};
      const r = await withImap(creds, async (client) => {
        const at = await locate(client, m, [fm.inbox || "INBOX", fm.sent, ...Object.values(fm.folders || {})].filter(Boolean) as string[]);
        if (!at) return null;
        const view = await fetchDisplay(client, at.folder, at.uid);
        return view ? { at, view } : null;
      });
      if (!r) {
        // Nicht (mehr) im Postfach: der gespeicherte Text ist alles, was es gibt.
        return { html: null, kind: "missing", text: m.body_text, source: "none" };
      }
      const view = mailHtml({ html: r.view.html, text: r.view.text, attachments: r.view.images.map((i) => ({ cid: i.cid, contentType: i.mime, content: i.content })) });
      const patch: Record<string, unknown> = { current_folder: r.at.folder, current_uid: r.at.uid };
      if (view.html.length <= MAX_CACHE_CHARS) patch.body_html = view.html;
      await sb.from("email_messages").update(patch).eq("id", m.id);
      return { html: view.html, kind: view.kind, source: "imap" };
    } catch (e) {
      // Postfach nicht erreichbar o. Ae.: wenigstens den gespeicherten Text zeigen.
      return { html: null, kind: "missing", text: m.body_text, source: "none", error: String((e as Error).message).slice(0, 200) };
    }
  },

  /**
   * Fehlende Anhaenge nachladen (z. B. nach einem Speicherfehler beim Abholen). Vorhandene Dateien bleiben unveraendert.
   * Kleine Mails ganz durch mailparser; grosse (> SLIM_MAIL_BYTES, 1 MB) Anhang fuer Anhang per IMAP – die ganze Quelle
   * durch mailparser sprengt dort das CPU-Limit (2 s) der Edge Function (HTTP 546).
   */
  async attachments_reload(sb, body) {
    const { data: m } = await sb.from("email_messages").select(COLS).eq("id", String(body.id || "")).maybeSingle();
    if (!m) throw new Error("Mail nicht gefunden.");
    const { acc, creds } = await account(sb, m.account_id);
    const fm = acc.folder_map || {};
    const { data: have } = await sb.from("email_attachments").select("id, filename, storage_path").eq("message_id", m.id);
    const rows = (have || []) as { id: string; filename: string; storage_path: string | null }[];
    const store = syncStore(sb);
    let saved = 0;
    let found = 0;
    const failed: string[] = [];
    // Gleichnamige Anhaenge (z. B. zweimal „Logo.svg“) der Reihe nach zuordnen, nicht alle auf die erste Zeile.
    const used = new Set<string>();
    /** Einen Anhang ablegen; `load` holt den Inhalt erst, wenn er wirklich fehlt. */
    const handle = async (n: number, a: Omit<ParsedAttachment, "content">, load: () => Promise<Uint8Array | null>) => {
      found++;
      const row = rows.find((r) => r.filename === a.filename && !used.has(r.id));
      if (row) used.add(row.id);
      if (row?.storage_path) return;
      // Auch ausgeblendete speichern – genau die fehlten bisher, wenn man sie doch brauchte.
      let path: string | null = null;
      let size = a.size;
      let ignored = isIgnorableAttachment(a);
      if (a.size <= MAX_ATTACHMENT_BYTES) {
        try {
          const content = await load();
          if (content) {
            size = content.length;
            ignored = isIgnorableAttachment({ ...a, size });
            path = `${acc.id}/${m.id}/${n}-${storageKeyName(a.filename)}`;
            await store.uploadAttachment(path, content, a.mime);
            saved++;
          }
        } catch (e) {
          path = null;
          failed.push(`${a.filename}: ${(e as Error).message}`.slice(0, 160));
        }
      }
      if (row) {
        // Eine Datei, die bisher wegen der alten Regel versteckt war und jetzt als echter Anhang gilt, wieder zeigen.
        const patch: Record<string, unknown> = { storage_path: path };
        if (!ignored) patch.is_ignored = false;
        await sb.from("email_attachments").update(patch).eq("id", row.id);
      } else {
        await store.insertAttachment({ message_id: m.id, filename: a.filename, mime: a.mime, size, storage_path: path, is_ignored: ignored });
      }
    };
    const located = await withImap(creds, async (client) => {
      const at = await locate(client, m, [fm.inbox || "INBOX", fm.sent, fm.trash, ...Object.values(fm.folders || {})].filter(Boolean) as string[]);
      if (!at) return false;
      const st = await fetchStructure(client, at.folder, at.uid);
      if (!st) return false;
      if (st.size > SLIM_MAIL_BYTES) {
        let n = 0;
        for (const ref of attachmentRefs(st.bodyStructure)) {
          n++;
          await handle(n, { filename: ref.filename, mime: ref.mime, size: ref.size, inline: ref.inline }, () => fetchPart(client, at.folder, at.uid, ref));
        }
        return true;
      }
      const source = await fetchSource(client, at.folder, at.uid);
      if (!source) return false;
      const parsed = await parseRaw(source);
      let n = 0;
      for (const a of parsed.attachments) {
        n++;
        await handle(n, a, async () => a.content);
      }
      return true;
    });
    if (!located) throw new Error("Die Mail liegt nicht mehr im Postfach.");
    if (found) await sb.from("email_messages").update({ has_attachments: true }).eq("id", m.id);
    return { found, saved, failed };
  },

  async trash(sb, body) {
    return await moveMany(sb, body, "trash");
  },

  async restore(sb, body) {
    return await moveMany(sb, body, "restore");
  },

  /** „Kein Spam": zurueck in den Posteingang und zur normalen Verarbeitung freigeben (KI, Push, „Zu entscheiden"). */
  async not_spam(sb, body) {
    const ids = (Array.isArray(body.ids) ? body.ids : []).map(String).slice(0, MAX_IDS);
    if (!ids.length) throw new Error("Keine Mails ausgewählt.");
    const { data: rows } = await sb.from("email_messages").select(COLS).in("id", ids).eq("spam_suspect", true);
    const byAccount = new Map<string, any[]>();
    for (const m of rows || []) (byAccount.get(m.account_id) ?? byAccount.set(m.account_id, []).get(m.account_id)!).push(m);
    let moved = 0;
    const errors: string[] = [];
    for (const [accountId, msgs] of byAccount) {
      const { acc, creds } = await account(sb, accountId);
      const fm = acc.folder_map || {};
      const inbox = fm.inbox || "INBOX";
      await withImap(creds, async (client) => {
        for (const m of msgs) {
          try {
            const at = await locate(client, m, fm.junk ? [fm.junk] : []);
            const patch: Record<string, unknown> = { spam_suspect: false, status: "neu", pushed_at: null, decided_at: null, attempts: 0 };
            if (at && at.folder !== inbox) {
              patch.current_uid = await moveMessage(client, at.folder, at.uid, inbox);
              patch.current_folder = inbox;
              moved++;
            } else if (at) {
              patch.current_uid = at.uid; patch.current_folder = at.folder;
            }
            // Nicht mehr im Postfach (z. B. in Thunderbird geloescht/verschoben): trotzdem freigeben, die App hat den Text.
            await sb.from("email_messages").update(patch).eq("id", m.id);
          } catch (e) {
            errors.push(`${String((e as Error).message).slice(0, 120)}`);
          }
        }
      });
    }
    return { moved, released: (rows || []).length - errors.length, errors };
  },
};

async function moveMany(sb: any, body: any, mode: "trash" | "restore") {
  const ids = (Array.isArray(body.ids) ? body.ids : []).map(String).slice(0, MAX_IDS);
  if (!ids.length) throw new Error("Keine Mails ausgewählt.");
  const { data: rows } = await sb.from("email_messages").select(COLS).in("id", ids);
  const byAccount = new Map<string, any[]>();
  for (const m of rows || []) (byAccount.get(m.account_id) ?? byAccount.set(m.account_id, []).get(m.account_id)!).push(m);

  let moved = 0;
  const notInMailbox: string[] = [];
  const errors: string[] = [];
  const now = new Date().toISOString();
  for (const [accountId, msgs] of byAccount) {
    const { acc, creds } = await account(sb, accountId);
    const fm = acc.folder_map || {};
    const inbox = fm.inbox || "INBOX";
    const dest = mode === "trash" ? fm.trash : inbox;
    if (!dest) { errors.push(`${acc.label || acc.address}: Papierkorb-Ordner unbekannt – Einstellungen → Postfächer → „Ordner anlegen & speichern“.`); continue; }
    await withImap(creds, async (client) => {
      for (const m of msgs) {
        if (mode === "trash" ? m.trashed_at : !m.trashed_at) continue; // schon dort
        try {
          const at = await locate(client, m, mode === "trash" ? [inbox] : [fm.trash]);
          let patch: Record<string, unknown>;
          if (!at) {
            // Im Postfach schon weg (z. B. in Thunderbird geloescht): nur in der App ein-/ausblenden.
            notInMailbox.push(m.id);
            patch = mode === "trash" ? { trashed_at: now } : { trashed_at: null };
          } else if (at.folder === dest) {
            patch = { trashed_at: mode === "trash" ? now : null, current_folder: dest, current_uid: at.uid };
          } else {
            const uid = await moveMessage(client, at.folder, at.uid, dest);
            patch = { trashed_at: mode === "trash" ? now : null, current_folder: dest, current_uid: uid };
            moved++;
          }
          // Im Papierkorb gibt es nichts mehr zu tun: offene Vorschlaege verwerfen, nicht weiter verarbeiten.
          if (mode === "trash") {
            patch.status = "erledigt";
            await sb.from("email_suggestions").update({ status: "abgelehnt", decided_at: now, result: { reason: "Papierkorb" } })
              .eq("message_id", m.id).eq("status", "offen");
          }
          await sb.from("email_messages").update(patch).eq("id", m.id);
        } catch (e) {
          errors.push(`${String((e as Error).message).slice(0, 120)}`);
        }
      }
    });
  }
  return { moved, notInMailbox: notInMailbox.length, errors };
}

Deno.serve(async (req) => {
  const pre = preflight(req);
  if (pre) return pre;
  const sb = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
  const body = await readJson(req);
  const user = await requireMailUser(req, sb);
  // Cron-Secret nur fuer das Nachladen von Anhaengen (Wartung), nie fuer Verschieben/Papierkorb.
  const cron = !user && body.action === "attachments_reload" && (await isCronCall(req, sb));
  if (!user && !cron) return fail("Nicht angemeldet oder kein Zugang zur Mail-App.", { code: "unauthorized" });
  const h = handlers[String(body.action || "")];
  if (!h) return fail("Unbekannte Aktion.");
  try {
    // Nur Mails der eigenen Postfaecher (Admin: alle).
    if (user) await assertMessages(sb, user, [body.id, ...(Array.isArray(body.ids) ? body.ids : []).slice(0, MAX_IDS)]);
    return ok(await h(sb, body));
  } catch (e) {
    return fail(String((e as Error)?.message || e).slice(0, 300));
  }
});
