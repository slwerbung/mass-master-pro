// Datei-Speicher `project-files`: Zugriffsschicht fuer den Browser.
//
// Dateien liegen in Cloudflare R2 (privat), alte noch in Supabase Storage. Die Edge Function `file-store`
// prueft die Berechtigung (Mitarbeiter/Kunde, wie die Storage-Policies) und stellt kurzlebige Links aus.
// Die Methoden sehen aus wie `supabase.storage.from("project-files")`, damit die Aufrufstellen unveraendert
// bleiben. Ist `file-store` nicht erreichbar oder R2 nicht konfiguriert, faellt jede Methode auf Supabase
// Storage zurueck — der Umstieg kann also in beliebiger Reihenfolge ausgerollt werden.

import { supabase } from "@/integrations/supabase/client";

const BUCKET = "project-files";
const CHUNK = 150;

type Err = { message: string } | null;
type UploadOpts = { contentType?: string; upsert?: boolean };

type Client = typeof supabase;

async function call<T>(sb: Client, body: Record<string, unknown>): Promise<T | null> {
  try {
    const { data, error } = await sb.functions.invoke("file-store", { body });
    if (error || !data || (data as any).error) return null;
    return data as T;
  } catch {
    return null;
  }
}

async function signMany(sb: Client, paths: string[], expiresIn: number): Promise<Record<string, string> | null> {
  const out: Record<string, string> = {};
  for (let i = 0; i < paths.length; i += CHUNK) {
    const r = await call<{ urls: Record<string, string> }>(sb, { action: "sign", paths: paths.slice(i, i + CHUNK), expiresIn });
    if (!r) return null; // Function nicht erreichbar -> Rueckfall auf Supabase
    Object.assign(out, r.urls);
  }
  return out;
}

async function upload(sb: Client, path: string, body: Blob | File | ArrayBuffer | Uint8Array, opts: UploadOpts = {}): Promise<{ data: { path: string } | null; error: Err }> {
  const signed = await call<{ urls?: Record<string, string>; unavailable?: boolean }>(sb, { action: "sign_put", paths: [path] });
  const putUrl = signed?.urls?.[path];
  if (putUrl) {
    try {
      const blob = body instanceof Blob ? body : new Blob([body as BlobPart]);
      const res = await fetch(putUrl, { method: "PUT", body: blob, headers: opts.contentType ? { "Content-Type": opts.contentType } : undefined });
      if (res.ok) {
        const c = await call<{ confirmed: string[] }>(sb, { action: "confirm", paths: [path] });
        if (c?.confirmed?.includes(path)) return { data: { path }, error: null };
        return { data: null, error: { message: "Upload nicht bestaetigt" } };
      }
      return { data: null, error: { message: `Upload fehlgeschlagen (${res.status})` } };
    } catch (e: any) {
      return { data: null, error: { message: e?.message || "Upload fehlgeschlagen" } };
    }
  }
  // R2 nicht aktiv: wie bisher zu Supabase.
  const { data, error } = await sb.storage.from(BUCKET).upload(path, body as any, { contentType: opts.contentType, upsert: !!opts.upsert });
  return { data: (data as any) ?? null, error: error ? { message: error.message } : null };
}

export function projectFilesFor(sb: Client) {
  return {
  upload: (path: string, body: Blob | File | ArrayBuffer | Uint8Array, opts: UploadOpts = {}) => upload(sb, path, body, opts),

  /** Vorhandene Datei ersetzen (gleicher Pfad). */
  update: (path: string, body: Blob | File | ArrayBuffer | Uint8Array, opts: UploadOpts = {}) => upload(sb, path, body, { ...opts, upsert: true }),

  async remove(paths: string[]): Promise<{ data: unknown; error: Err }> {
    const list = [...new Set(paths.filter(Boolean))];
    if (list.length === 0) return { data: [], error: null };
    for (let i = 0; i < list.length; i += CHUNK) {
      const part = list.slice(i, i + CHUNK);
      const r = await call<{ ok: boolean }>(sb, { action: "remove", paths: part });
      if (!r || r.ok !== true) {
        const { error } = await sb.storage.from(BUCKET).remove(part);
        if (error) return { data: null, error: { message: error.message } };
      }
    }
    return { data: list, error: null };
  },

  async createSignedUrl(path: string, expiresIn = 3600): Promise<{ data: { signedUrl: string } | null; error: Err }> {
    const urls = await signMany(sb, [path], expiresIn);
    if (urls) {
      return urls[path] ? { data: { signedUrl: urls[path] }, error: null } : { data: null, error: { message: "Kein Zugriff oder Datei nicht gefunden" } };
    }
    const { data, error } = await sb.storage.from(BUCKET).createSignedUrl(path, expiresIn);
    return { data: data ? { signedUrl: data.signedUrl } : null, error: error ? { message: error.message } : null };
  },

  async createSignedUrls(paths: string[], expiresIn = 3600): Promise<{ data: { path: string | null; signedUrl: string }[] | null; error: Err }> {
    const urls = await signMany(sb, paths, expiresIn);
    if (urls) return { data: Object.entries(urls).map(([path, signedUrl]) => ({ path, signedUrl })), error: null };
    const { data, error } = await sb.storage.from(BUCKET).createSignedUrls(paths, expiresIn);
    return { data: (data as any) ?? null, error: error ? { message: error.message } : null };
  },
  };
}

export const projectFiles = projectFilesFor(supabase);
