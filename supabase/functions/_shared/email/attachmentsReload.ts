// Anhaenge einer Mail bei Bedarf aus dem Postfach (IMAP) holen. Der Speicher (Bucket email-attachments) ist nur ein
// Zwischenspeicher: Dateien werden nach wenigen Tagen entfernt (email-retention), bei Bedarf kommen sie von hier wieder.
// `reloadAttachments` laedt fehlende Dateien nach; `ensureAttachments` tut das nur, wenn von den gewuenschten Anhaengen
// wirklich einer fehlt (kein IMAP-Zugriff, solange alles noch im Speicher liegt).

import { accountPassword } from "./config.ts";
import { fetchPart, fetchSource, fetchStructure, findUidByMessageId, withImap } from "./imap.ts";
import { attachmentRefs, SLIM_MAIL_BYTES } from "./bigMail.ts";
import type { ParsedAttachment } from "./parse.ts";
import { parseRaw } from "./parseRaw.ts";
import { syncStore } from "./store.ts";
import { MAX_ATTACHMENT_BYTES } from "./sync.ts";
import { isIgnorableAttachment, storageKeyName } from "./mail.ts";

export const MESSAGE_COLS = "id, account_id, message_id, folder, uid, current_folder, current_uid, trashed_at, body_html, body_text";
const COLS = MESSAGE_COLS;

export async function account(sb: any, id: string) {
  const { data } = await sb.from("email_accounts").select("*").eq("id", id).maybeSingle();
  if (!data) throw new Error("Postfach nicht gefunden.");
  return { acc: data, creds: { host: data.imap_host, port: data.imap_port, user: data.username, pass: await accountPassword(data) } };
}

/** Wo liegt die Mail gerade? Suche per Message-ID – eine gespeicherte UID kann nach Verschieben in Thunderbird veraltet sein. */
export async function locate(client: any, m: any, extra: string[] = []): Promise<{ folder: string; uid: number } | null> {
  const folders = [...new Set([m.current_folder, m.folder, ...extra].filter(Boolean))] as string[];
  for (const f of folders) {
    const uid = await findUidByMessageId(client, f, m.message_id).catch(() => null);
    if (uid != null) return { folder: f, uid };
  }
  return null;
}

export async function reloadAttachments(sb: any, messageId: string) {
  const { data: m } = await sb.from("email_messages").select(COLS).eq("id", messageId).maybeSingle();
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
}


/**
 * Stellt sicher, dass die genannten Anhaenge (ohne Angabe: alle nicht ausgeblendeten) im Speicher liegen. Fehlt keiner,
 * passiert nichts. Wirft mit verstaendlicher Meldung, wenn die Mail nicht mehr im Postfach liegt.
 */
export async function ensureAttachments(sb: any, messageId: string, ids?: string[]): Promise<void> {
  let q = sb.from("email_attachments").select("id, storage_path, is_ignored, size").eq("message_id", messageId);
  if (ids?.length) q = q.in("id", ids); else q = q.eq("is_ignored", false);
  const { data } = await q;
  const missing = (data || []).filter((a: any) => !a.storage_path && (a.size ?? 0) <= MAX_ATTACHMENT_BYTES);
  if (!missing.length) return;
  try {
    await reloadAttachments(sb, messageId);
  } catch (e) {
    throw new Error(`Anhänge nicht mehr im Speicher und nicht abrufbar: ${(e as Error).message}`.slice(0, 220));
  }
}
