# Datei-Speicher in Cloudflare R2

**Ziel:** Fotos/PDFs von CaptFix (`project-files`) liegen nicht mehr im Supabase-Storage (Speicher- und Datenverkehrs-Limit),
sondern in Cloudflare R2 (10 GB gratis, kein Datenverkehrs-Aufpreis). Der Bucket bleibt **privat**; Zugriff nur ueber kurzlebige,
signierte Links.

## Aufbau

| Teil | Aufgabe |
|---|---|
| `public.r2_objects` | Verzeichnis: welche Pfade liegen in R2. Alle anderen liegen noch in Supabase. |
| Edge Function `file-store` | Prueft die Berechtigung (wie die Storage-Policies: `is_staff()` oder `current_customer_id()`), stellt Links aus, traegt Uploads ein, fuehrt den Umzug aus. |
| `_shared/r2.ts`, `_shared/fileStore.ts` | R2-Zugriff (SigV4 mit aws4fetch) und die Schicht „R2 zuerst, Supabase als Rueckfall“ fuer Server-Code. |
| `src/lib/projectFiles.ts` | Browser-Gegenstueck zu `supabase.storage.from("project-files")` (upload/update/remove/createSignedUrl(s)). Faellt auf Supabase zurueck, wenn `file-store` nicht erreichbar oder R2 nicht konfiguriert ist. |

Die Reihenfolge von Deploy, Umzug und Frontend ist egal: Pfade in `r2_objects` kommen aus R2, alles andere aus Supabase.

## Einrichtung (einmalig)

1. **Cloudflare → R2 → API-Token** (Objekt lesen & schreiben, nur Bucket `speicher-captfix`).
2. **Supabase → Edge Functions → Secrets** setzen (nie im Chat/Code):
   `R2_ENDPOINT` (`https://<konto>.r2.cloudflarestorage.com`, ohne Bucket), `R2_BUCKET` (`speicher-captfix`),
   `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`.
3. **R2-Bucket → Einstellungen → CORS** (sonst blockt der Browser GET/PUT auf die signierten Links):
   ```json
   [{
     "AllowedOrigins": ["https://<produktions-domain>", "https://mass-master-pro.vercel.app", "http://localhost:8080"],
     "AllowedMethods": ["GET", "PUT", "HEAD"],
     "AllowedHeaders": ["Content-Type"],
     "MaxAgeSeconds": 3600
   }]
   ```
4. Deploy (jeweils `verify_jwt: false`): `file-store`, `archive-compact`, `meeting-notes`, `submit-layout`, `submit-design-briefing`,
   `submit-vehicle-request`, `admin-manage` (nutzt `_shared/archiveAdmin.ts`) und alle Functions, die `_shared/aufmassPdf.ts` einbinden.
5. Migration `20261214120000_r2_objects.sql` anwenden.

## Umzug der Bestandsdateien

`file-store` Aktion `migrate` kopiert je Aufruf bis zu 50 Dateien von Supabase nach R2, prueft die Groesse und traegt sie in
`r2_objects` ein. Es wird **nichts geloescht**. Ausgeloest per pg_cron (Header `x-cron-secret`, wie die Mail-Jobs). Fortschritt:
Aktion `status` bzw. `select public.r2_pending_count()`.

Loeschen aus Supabase ist ein **eigener, bewusst bestaetigter Schritt** (erst nach Abgleich Anzahl/Bytes je Ordner), nie automatisch.

## Was sich dadurch aendert / worauf achten

- `storage_orphans()` und `storage_objects_report()` lesen beide Speicher (Supabase + `r2_objects`). Die Loeschung verwaister
  Dateien geht ueber `createFileStore().remove()` und raeumt beide Seiten.
- „Fotos verkleinern“ (archive-compact): bei aktivem R2 laedt der Browser das verkleinerte Foto per Link nach R2; `image_done`
  traegt den Pfad ein. Ohne R2 wie bisher (Supabase Upload-Token).
- Bildumwandlung ueber Supabase (`transform`) gibt es im Tarif nicht und fuer R2-Dateien ohnehin nicht.
- Hochladen: `upsert:false` pruft in R2 nicht auf vorhandene Pfade. Alle Pfade enthalten eine UUID bzw. Zeitstempel+Zufall.
- Mail-Anhaenge (`email-attachments`) sind nicht Teil davon.
