// Datei-Speicher `project-files` fuer Server-Code: R2 zuerst, Supabase Storage als Rueckfall.
//
// Welche Datei wo liegt, steht in public.r2_objects. Pfade in der Tabelle liegen in R2, alle anderen
// noch im Supabase-Bucket. Neue Dateien gehen nach R2, sobald die R2-Secrets gesetzt sind; vorher
// (oder bei fehlender Konfiguration) arbeitet alles unveraendert gegen Supabase.

import { deleteObject, getObject, headSize, presignGet, putObject, r2Config, type R2Config } from "./r2.ts";

const BUCKET = "project-files";
const CHUNK = 200;

// deno-lint-ignore no-explicit-any
type Sb = any;

export type FileStore = {
  /** true, wenn neue Dateien nach R2 gehen. */
  readonly r2: boolean;
  locate(paths: string[]): Promise<Set<string>>;
  upload(path: string, body: Uint8Array | Blob, contentType?: string): Promise<void>;
  /** Wie upload, meldet Fehler aber als Rueckgabewert ({ error }) statt per Exception. */
  put(path: string, body: Uint8Array | Blob, contentType?: string): Promise<{ error: { message: string } | null }>;
  download(path: string): Promise<Blob | null>;
  remove(paths: string[]): Promise<void>;
  signedUrls(paths: string[], ttl?: number): Promise<Record<string, string>>;
  /** Nach direktem Browser-Upload: prueft Groesse in R2 und traegt den Pfad ein. */
  confirm(path: string): Promise<boolean>;
};

export function createFileStore(sb: Sb, cfg: R2Config | null = r2Config()): FileStore {
  async function locate(paths: string[]): Promise<Set<string>> {
    const found = new Set<string>();
    if (!cfg) return found;
    for (let i = 0; i < paths.length; i += CHUNK) {
      const part = paths.slice(i, i + CHUNK);
      const { data, error } = await sb.from("r2_objects").select("path").in("path", part);
      if (error) throw new Error(`r2_objects: ${error.message}`);
      for (const r of data || []) found.add(r.path);
    }
    return found;
  }

  async function record(path: string, size: number) {
    const { error } = await sb.from("r2_objects").upsert({ path, size }, { onConflict: "path" });
    if (error) throw new Error(`r2_objects: ${error.message}`);
  }

  const self: FileStore = {
    r2: !!cfg,
    locate,
    async put(path, body, contentType) {
      try { await self.upload(path, body, contentType); return { error: null }; }
      catch (e) { return { error: { message: String((e as Error).message || e) } }; }
    },

    async upload(path, body, contentType) {
      if (!cfg) {
        const { error } = await sb.storage.from(BUCKET).upload(path, body, { contentType, upsert: true });
        if (error) throw new Error(error.message);
        return;
      }
      const bytes = body instanceof Blob ? new Uint8Array(await body.arrayBuffer()) : body;
      await putObject(cfg, path, bytes, contentType);
      await record(path, bytes.byteLength);
    },

    async download(path) {
      if (cfg && (await locate([path])).has(path)) {
        const res = await getObject(cfg, path);
        return res ? await res.blob() : null;
      }
      const { data, error } = await sb.storage.from(BUCKET).download(path);
      return error ? null : data;
    },

    async remove(paths) {
      if (paths.length === 0) return;
      const inR2 = await locate(paths);
      if (cfg) {
        for (const p of inR2) await deleteObject(cfg, p);
        for (let i = 0; i < paths.length; i += CHUNK) {
          const { error } = await sb.from("r2_objects").delete().in("path", paths.slice(i, i + CHUNK));
          if (error) throw new Error(`r2_objects: ${error.message}`);
        }
      }
      // Dateien koennen waehrend des Umzugs in beiden Speichern liegen: immer auch in Supabase loeschen.
      for (let i = 0; i < paths.length; i += 100) {
        await sb.storage.from(BUCKET).remove(paths.slice(i, i + 100));
      }
    },

    async signedUrls(paths, ttl = 3600) {
      const out: Record<string, string> = {};
      const unique = [...new Set(paths.filter(Boolean))];
      const inR2 = await locate(unique);
      const rest: string[] = [];
      for (const p of unique) {
        if (cfg && inR2.has(p)) out[p] = await presignGet(cfg, p, ttl);
        else rest.push(p);
      }
      if (rest.length) {
        const { data } = await sb.storage.from(BUCKET).createSignedUrls(rest, ttl);
        for (const row of data || []) if (row?.signedUrl && row.path) out[row.path] = row.signedUrl;
      }
      return out;
    },

    async confirm(path) {
      if (!cfg) return false;
      const size = await headSize(cfg, path);
      if (size === null) return false;
      await record(path, size);
      return true;
    },
  };
  return self;
}
