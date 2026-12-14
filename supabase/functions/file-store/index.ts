// Edge function: Datei-Speicher `project-files` fuer den Browser.
//
// Der Bucket bleibt privat. Diese Function stellt kurzlebige Links aus – dieselbe Berechtigung wie
// vorher die Storage-Policies: Mitarbeiter (is_staff()) und Kunden (current_customer_id()) duerfen
// lesen, hochladen, loeschen; sonst niemand. Admin-Aktionen nur mit Rolle admin.
//
//   POST { action, ... }   Authorization: Bearer <Supabase-Sitzung>
//     sign      { paths[], expiresIn? }          -> { urls: { pfad: url } }   R2-Link oder Supabase-Link
//     sign_put  { paths[] }                      -> { urls: { pfad: url } } | { unavailable: true }   Link zum Hochladen nach R2
//     confirm   { paths[] }                      -> { confirmed: [pfad] }      prueft Upload, traegt Pfad ein
//     remove    { paths[] }                      -> { ok: true }
//     migrate   { limit? }          (admin oder pg_cron)      -> { copied, skipped, failed, remaining }
//     status    (admin oder pg_cron)                         -> { r2Configured, inR2, inSupabase }
//
// Ohne R2-Secrets (R2_ENDPOINT, R2_BUCKET, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY) arbeitet sign weiter mit
// Supabase; sign_put meldet { unavailable: true }, und der Browser laedt wie bisher direkt zu Supabase hoch.

import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { createFileStore } from "../_shared/fileStore.ts";
import { headSize, presignPut, putObject, r2Config } from "../_shared/r2.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

const MAX_PATHS = 200;
const MAX_MIGRATE_BYTES = 40 * 1024 * 1024;

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { ...corsHeaders, "Content-Type": "application/json" } });
}

/** Nur saubere, relative Pfade: keine "..", kein fuehrender Schraegstrich, keine Steuerzeichen. */
function validPath(p: unknown): p is string {
  return typeof p === "string" && p.length > 0 && p.length < 500 && !p.startsWith("/") &&
    !p.split("/").some((s) => s === ".." || s === "." || s === "") && !/[\x00-\x1f]/.test(p);
}

function pathsOf(body: Record<string, unknown>): string[] | null {
  const raw = body.paths;
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_PATHS) return null;
  return raw.every(validPath) ? (raw as string[]) : null;
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: corsHeaders });
  if (req.method !== "POST") return json({ error: "POST erforderlich" }, 405);

  try {
    const url = Deno.env.get("SUPABASE_URL")!;
    const sb = createClient(url, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, { auth: { persistSession: false } });
    const store = createFileStore(sb);
    const cfg = r2Config();

    // Der Umzug laeuft per pg_cron (wie die Mail-Jobs: Header x-cron-secret = app_config.email_cron_secret) und nur dafuer.
    let isCron = false;
    const cronHeader = req.headers.get("x-cron-secret");
    if (cronHeader) {
      const { data: cs } = await sb.from("app_config").select("value").eq("key", "email_cron_secret").maybeSingle();
      isCron = !!cs?.value && cs.value === cronHeader;
      if (!isCron) return json({ error: "Unauthorized" }, 401);
    }

    let userId = "";
    if (!isCron) {
      const auth = req.headers.get("Authorization") || "";
      if (!auth.startsWith("Bearer ")) return json({ error: "Unauthorized" }, 401);
      const asUser = createClient(url, Deno.env.get("SUPABASE_ANON_KEY")!, {
        global: { headers: { Authorization: auth } },
        auth: { persistSession: false, autoRefreshToken: false },
      });
      const { data: u } = await asUser.auth.getUser();
      if (!u?.user) return json({ error: "Unauthorized" }, 401);
      userId = u.user.id;

      // Dieselben Regeln wie die Storage-Policies auf project-files.
      const [staff, customer] = await Promise.all([asUser.rpc("is_staff"), asUser.rpc("current_customer_id")]);
      if (staff.data !== true && !customer.data) return json({ error: "Forbidden" }, 403);
    }

    const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
    const action = String(body.action || "");
    if (isCron && action !== "migrate" && action !== "status") return json({ error: "Forbidden" }, 403);

    if (action === "sign") {
      const paths = pathsOf(body);
      if (!paths) return json({ error: "paths ungueltig" }, 400);
      const ttl = Math.min(Math.max(Number(body.expiresIn) || 3600, 60), 86400);
      return json({ urls: await store.signedUrls(paths, ttl) });
    }

    if (action === "sign_put") {
      // Ohne R2-Konfiguration laedt der Browser wie bisher zu Supabase hoch.
      if (!cfg) return json({ unavailable: true });
      const paths = pathsOf(body);
      if (!paths) return json({ error: "paths ungueltig" }, 400);
      const urls: Record<string, string> = {};
      for (const p of paths) urls[p] = await presignPut(cfg, p, 900);
      return json({ urls });
    }

    if (action === "confirm") {
      const paths = pathsOf(body);
      if (!paths) return json({ error: "paths ungueltig" }, 400);
      const confirmed: string[] = [];
      for (const p of paths) if (await store.confirm(p)) confirmed.push(p);
      return json({ confirmed });
    }

    if (action === "remove") {
      const paths = pathsOf(body);
      if (!paths) return json({ error: "paths ungueltig" }, 400);
      await store.remove(paths);
      return json({ ok: true });
    }

    // ---- Admin ----
    if (action === "migrate" || action === "status") {
      if (!isCron) {
        const { data: prof } = await sb.from("profiles").select("role").eq("id", userId).eq("is_active", true).maybeSingle();
        if (prof?.role !== "admin") return json({ error: "Nur fuer Admins" }, 403);
      }

      if (action === "status") {
        const [{ count: inR2 }, { data: left }] = await Promise.all([
          sb.from("r2_objects").select("path", { count: "exact", head: true }),
          sb.rpc("r2_pending_count"),
        ]);
        return json({ r2Configured: !!cfg, inR2: inR2 ?? 0, inSupabase: left ?? null });
      }

      if (!cfg) return json({ error: "r2_not_configured" }, 409);
      const limit = Math.min(Math.max(Number(body.limit) || 20, 1), 50);
      const { data: todo, error } = await sb.rpc("r2_pending_objects", { max_rows: limit });
      if (error) return json({ error: error.message }, 500);

      let copied = 0, skipped = 0;
      const failed: { path: string; reason: string }[] = [];
      for (const o of (todo || []) as { name: string; size: number; mime: string | null }[]) {
        try {
          if (o.size > MAX_MIGRATE_BYTES) { skipped++; failed.push({ path: o.name, reason: "zu gross fuer den Umzug (>40 MB)" }); continue; }
          const { data: blob, error: dErr } = await sb.storage.from("project-files").download(o.name);
          if (dErr || !blob) throw new Error(dErr?.message || "Download fehlgeschlagen");
          const bytes = new Uint8Array(await blob.arrayBuffer());
          await putObject(cfg, o.name, bytes, o.mime || undefined);
          const size = await headSize(cfg, o.name);
          if (size !== bytes.byteLength) throw new Error(`Groesse in R2 ${size} statt ${bytes.byteLength}`);
          const { error: rErr } = await sb.from("r2_objects").upsert({ path: o.name, size }, { onConflict: "path" });
          if (rErr) throw new Error(rErr.message);
          copied++;
        } catch (e) {
          failed.push({ path: o.name, reason: String((e as Error).message || e).slice(0, 200) });
        }
      }
      const { data: remaining } = await sb.rpc("r2_pending_count");
      return json({ copied, skipped, failed, remaining });
    }

    return json({ error: "Unbekannte Aktion" }, 400);
  } catch (e) {
    return json({ error: String((e as Error).message || e) }, 500);
  }
});
