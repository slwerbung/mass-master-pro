// Cloudflare R2 (S3-kompatibel) fuer den Datei-Speicher `project-files`.
//
// Zugangsdaten stehen NUR als Edge-Function-Secrets (Supabase Dashboard → Edge Functions → Secrets),
// nie im Code, im Browser oder im Chat:
//   R2_ENDPOINT          https://<account>.r2.cloudflarestorage.com   (ohne Bucket-Namen)
//   R2_BUCKET            speicher-captfix
//   R2_ACCESS_KEY_ID
//   R2_SECRET_ACCESS_KEY
//
// Der Bucket bleibt privat. Browser bekommen nur kurzlebige, signierte Links (Pfad-Stil).

import { AwsClient } from "npm:aws4fetch@1.0.20";

export type R2Config = { endpoint: string; bucket: string; client: AwsClient };

export function r2Config(): R2Config | null {
  const endpoint = (Deno.env.get("R2_ENDPOINT") || "").replace(/\/+$/, "");
  const bucket = Deno.env.get("R2_BUCKET") || "";
  const accessKeyId = Deno.env.get("R2_ACCESS_KEY_ID") || "";
  const secretAccessKey = Deno.env.get("R2_SECRET_ACCESS_KEY") || "";
  if (!endpoint || !bucket || !accessKeyId || !secretAccessKey) return null;
  return { endpoint, bucket, client: new AwsClient({ accessKeyId, secretAccessKey, service: "s3", region: "auto" }) };
}

/** Schluessel segmentweise kodieren (Schraegstriche bleiben). */
export function keyUrl(cfg: R2Config, key: string): string {
  return `${cfg.endpoint}/${cfg.bucket}/${key.split("/").map(encodeURIComponent).join("/")}`;
}

async function presign(cfg: R2Config, method: "GET" | "PUT", key: string, ttl: number, extra: Record<string, string> = {}): Promise<string> {
  const u = new URL(keyUrl(cfg, key));
  u.searchParams.set("X-Amz-Expires", String(Math.min(Math.max(Math.floor(ttl), 60), 86400)));
  for (const [k, v] of Object.entries(extra)) u.searchParams.set(k, v);
  const signed = await cfg.client.sign(new Request(u.toString(), { method }), { aws: { signQuery: true } });
  return signed.url;
}

export function presignGet(cfg: R2Config, key: string, ttl = 3600): Promise<string> {
  return presign(cfg, "GET", key, ttl);
}

/** Link zum direkten Hochladen aus dem Browser. Content-Type wird NICHT mitsigniert (Browser setzt ihn selbst). */
export function presignPut(cfg: R2Config, key: string, ttl = 900): Promise<string> {
  return presign(cfg, "PUT", key, ttl);
}

/** Groesse in Bytes oder null, wenn das Objekt nicht existiert. */
export async function headSize(cfg: R2Config, key: string): Promise<number | null> {
  const res = await cfg.client.fetch(keyUrl(cfg, key), { method: "HEAD" });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`R2 HEAD ${res.status}`);
  return Number(res.headers.get("content-length") || 0);
}

export async function putObject(cfg: R2Config, key: string, body: Uint8Array | Blob | ArrayBuffer, contentType?: string): Promise<void> {
  const res = await cfg.client.fetch(keyUrl(cfg, key), {
    method: "PUT",
    body: body as BodyInit,
    headers: contentType ? { "Content-Type": contentType } : {},
  });
  if (!res.ok) throw new Error(`R2 PUT ${res.status}: ${(await res.text()).slice(0, 200)}`);
}

export async function getObject(cfg: R2Config, key: string): Promise<Response | null> {
  const res = await cfg.client.fetch(keyUrl(cfg, key), { method: "GET" });
  if (res.status === 404) { await res.body?.cancel(); return null; }
  if (!res.ok) throw new Error(`R2 GET ${res.status}`);
  return res;
}

export async function deleteObject(cfg: R2Config, key: string): Promise<void> {
  const res = await cfg.client.fetch(keyUrl(cfg, key), { method: "DELETE" });
  if (!res.ok && res.status !== 404) throw new Error(`R2 DELETE ${res.status}`);
}
