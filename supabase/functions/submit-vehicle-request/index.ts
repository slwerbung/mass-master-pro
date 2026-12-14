// Edge function: submit a vehicle inquiry from a customer-facing form.
//
// Flow:
// 1. Validate input + spam-check (honeypot field)
// 2. Look up email in HERO contacts (only if HERO active)
//    - found:   use existing customer_id
//    - missing: if signup data provided -> create new customer
//                else: return needs_signup so the form can show extra fields
// 3. Create app project (Supabase) and HERO project_match (if HERO active)
// 4. Upload images to Supabase Storage and mirror them to HERO
// 5. Send notification email to info@slwerbung.de via Resend
//
// All HERO operations are best-effort: if HERO breaks halfway, we still
// finalize the local project and notify, so no inquiries get lost.
//
// Two form variants share this function (`inquiryType`):
// - "fahrzeug" (default): /fahrzeug-anfrage, dynamic fields from
//   vehicle_field_config, at least one image.
// - "wohnmobil_reparatur": /wohnmobil-reparatur, for camper repair shops.
//   Only Kennzeichen, Hersteller and Modell (`repairFields`), images optional.
//   We come by for the detailed survey afterwards, so the mail, HERO notes
//   and the automation trigger say so.

import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { dispatchAutomations } from "../_shared/automations.ts";
import { createFileStore } from "../_shared/fileStore.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

const HERO_GRAPHQL_URL = "https://login.hero-software.de/api/external/v7/graphql";
const HERO_UPLOAD_URL = "https://login.hero-software.de/app/v8/FileUploads/upload";

interface FormData {
  email: string;
  vehicleFields: Record<string, string>; // dynamic fields from vehicle_field_config
  // signupData is sent on the second submit when HERO didn't find the email
  signupData?: {
    salutation?: string;
    firstName?: string;
    lastName: string;
    companyName?: string;
    legalForm?: string;
    phone?: string;
    mobile?: string;
    street?: string;
    zip?: string;
    city?: string;
  };
  // Images come up as base64-encoded data URLs - the form compresses
  // them in the browser before sending so payload stays manageable.
  images: { dataUrl: string; filename: string }[];
  // Honeypot - real humans never fill this in
  website?: string;
  inquiryType?: "fahrzeug" | "wohnmobil_reparatur";
  // Only for inquiryType "wohnmobil_reparatur" - fixed fields, mapped onto
  // the matching vehicle_field_config keys server-side.
  repairFields?: { kennzeichen?: string; hersteller?: string; modell?: string };
}

type InquiryKind = "fahrzeug" | "wohnmobil_reparatur";

// Everything that differs between the two form variants in one place.
const INQUIRY_VARIANTS: Record<InquiryKind, {
  source: string;
  defaultNotes: string;
  mailFrom: string;
  mailSubject: string;
  mailHeading: string;
  mailNextStep: string;
  titlePrefix: string;
  heroImagePrefix: string;
  automationTrigger: string;
}> = {
  fahrzeug: {
    source: "Fahrzeug-Anfrage Website",
    defaultNotes: "Anfrage für Fahrzeugbeschriftung über das Webformular",
    // From-address must use the verified captfix.app domain so Resend
    // accepts the send. The display name makes the mail recognizable.
    mailFrom: "FAHRZEUG-ANFRAGE <notifications@captfix.app>",
    mailSubject: "Fahrzeug-Anfrage",
    mailHeading: "Neue Fahrzeug-Anfrage",
    mailNextStep: "",
    titlePrefix: "",
    heroImagePrefix: "fahrzeug",
    automationTrigger: "vehicle_inquiry_submitted",
  },
  wohnmobil_reparatur: {
    source: "Wohnmobil-Reparatur Website",
    defaultNotes: "Anfrage für Wohnmobil-Reparaturbeschriftung über das Webformular",
    mailFrom: "WOHNMOBIL-REPARATUR <notifications@captfix.app>",
    mailSubject: "Wohnmobil-Reparatur",
    mailHeading: "Neue Wohnmobil-Reparaturbeschriftung",
    mailNextStep: "Nächster Schritt: Termin für die Abnahme am Fahrzeug vereinbaren (dem Kunden wurde eine Rückmeldung in der Regel noch am selben Tag angekündigt).",
    titlePrefix: "Reparatur",
    heroImagePrefix: "wohnmobil",
    automationTrigger: "camper_repair_inquiry_submitted",
  },
};

// Fixed repair-form fields -> label aliases in vehicle_field_config. Values
// are stored under the matching config key so VehicleDetail shows them like
// any other vehicle field; without a match we fall back to a stable key.
const REPAIR_FIELD_DEFS: { name: "kennzeichen" | "hersteller" | "modell"; label: string; aliases: string[] }[] = [
  { name: "kennzeichen", label: "Kennzeichen", aliases: ["kennzeichen", "nummernschild", "amtliches"] },
  { name: "hersteller", label: "Hersteller", aliases: ["hersteller", "marke", "fabrikat"] },
  { name: "modell", label: "Modell", aliases: ["modell", "model", "fahrzeugbezeichnung"] },
];

// ---- HERO operations ----

async function heroFetchContact(apiKey: string, contactId: number): Promise<{ id: number; displayName: string; address?: { street?: string; city?: string; zipcode?: string } } | null> {
  // Fetch a single contact by id - used to load the company record after
  // we matched a contact person and need the firm's display name + address.
  // The Lead API requires an address with at least a zipcode, so we pull
  // the customer's stored address from HERO when re-using an existing
  // contact rather than asking the user to type it again.
  const query = `
    query Get($ids: [Int]) {
      contacts(ids: $ids) {
        id
        full_name
        company_name
        first_name
        last_name
        address {
          street
          city
          zipcode
        }
      }
    }
  `;
  try {
    const resp = await fetch(HERO_GRAPHQL_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({ query, variables: { ids: [contactId] } }),
    });
    const data = await resp.json();
    const hit = data?.data?.contacts?.[0];
    if (!hit) return null;
    const displayName =
      hit.company_name ||
      hit.full_name ||
      [hit.first_name, hit.last_name].filter(Boolean).join(" ") ||
      "";
    const address = hit.address ? {
      street: hit.address.street || undefined,
      city: hit.address.city || undefined,
      zipcode: hit.address.zipcode || undefined,
    } : undefined;
    return { id: hit.id, displayName, address };
  } catch (e) {
    console.warn("heroFetchContact failed", e);
    return null;
  }
}

async function heroSearchContactByEmail(apiKey: string, email: string): Promise<{ id: number; isContactPerson: boolean; parentCustomerId: number; displayName: string; address?: { street?: string; city?: string; zipcode?: string } } | null> {
  // contacts(search) does substring matching across fields. We additionally
  // filter the response to require an exact email hit, since "info@x.de"
  // matched against name fields could otherwise return false positives.
  const query = `
    query Search($search: String) {
      contacts(search: $search) {
        id
        email
        is_contact_person
        parent_customer_id
        full_name
        company_name
        first_name
        last_name
        address {
          street
          city
          zipcode
        }
      }
    }
  `;
  try {
    const resp = await fetch(HERO_GRAPHQL_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({ query, variables: { search: email } }),
    });
    const data = await resp.json();
    const contacts = data?.data?.contacts || [];
    const hit = contacts.find((c: any) => (c.email || "").toLowerCase() === email.toLowerCase());
    if (!hit) return null;
    // Pick the most useful display name: full_name if HERO computed one,
    // else company_name, else assembled first+last.
    const displayName =
      hit.full_name ||
      hit.company_name ||
      [hit.first_name, hit.last_name].filter(Boolean).join(" ") ||
      "";
    const address = hit.address ? {
      street: hit.address.street || undefined,
      city: hit.address.city || undefined,
      zipcode: hit.address.zipcode || undefined,
    } : undefined;
    return {
      id: hit.id,
      isContactPerson: !!hit.is_contact_person,
      parentCustomerId: hit.parent_customer_id || 0,
      displayName,
      address,
    };
  } catch (e) {
    console.warn("heroSearchContactByEmail failed", e);
    return null;
  }
}

// Öffentliche/kostenlose Maildienste — hier NIEMALS nach Domain zuordnen,
// sonst landen alle z. B. @gmail.com-Anfragen beim selben Kunden.
const FREE_EMAIL_DOMAINS = new Set([
  "gmail.com", "googlemail.com", "gmx.de", "gmx.net", "gmx.at", "gmx.ch",
  "web.de", "t-online.de", "yahoo.com", "yahoo.de", "ymail.com",
  "hotmail.com", "hotmail.de", "outlook.com", "outlook.de", "live.com", "live.de",
  "icloud.com", "me.com", "mac.com", "aol.com", "aol.de", "freenet.de",
  "arcor.de", "mail.de", "posteo.de", "protonmail.com", "proton.me", "msn.com",
]);

// Fallback: kein exakter E-Mail-Treffer, aber die DOMAIN (@firma.de) ist in
// HERO bekannt → Bestandskunde, auch wenn der Teil vor dem @ neu ist.
// Nur für Firmen-Domains (keine Freemailer).
//
// Eine Domain gehört in der Praxis oft zu mehreren HERO-Kunden: die Firma
// selbst plus Mitarbeiter, die privat mit Dienstadresse angelegt sind, ein
// Verein, dessen Ansprechpartner die Firmenadresse nutzt, oder die Firma ist
// doppelt angelegt. Statt dann aufzugeben (früheres Verhalten → Neukunde),
// nehmen wir den naheliegendsten Kunden:
//   1. Firmenkunde vor Privatkunde
//   2. mit hinterlegter PLZ (sonst kann kein HERO-Projekt angelegt werden)
//   3. die meisten Kontakte mit dieser Domain
//   4. bei Gleichstand der älteste Datensatz (kleinste ID)
// Die Mail an info@ weist auf die Domain-Zuordnung hin, damit sie geprüft wird.
async function heroMatchByDomain(apiKey: string, email: string): Promise<{ id: number; isContactPerson: boolean; parentCustomerId: number; displayName: string; address?: { street?: string; city?: string; zipcode?: string }; domain: string; candidateCount: number } | null> {
  const domain = (email.split("@")[1] || "").toLowerCase().trim();
  if (!domain || FREE_EMAIL_DOMAINS.has(domain)) return null;
  const query = `
    query Search($search: String) {
      contacts(search: $search) {
        id
        email
        type
        is_contact_person
        parent_customer_id
        full_name
        company_name
        first_name
        last_name
        address { street city zipcode }
      }
    }
  `;
  try {
    const resp = await fetch(HERO_GRAPHQL_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({ query, variables: { search: "@" + domain } }),
    });
    const data = await resp.json();
    const contacts: any[] = (data?.data?.contacts || [])
      .filter((c: any) => (c.email || "").toLowerCase().endsWith("@" + domain));
    if (contacts.length === 0) return null;
    // Auf den zugehörigen Kunden auflösen (Ansprechpartner → Mutterkunde)
    // und pro Kunde bewerten.
    const customerIdOf = (c: any) => Number((c.is_contact_person && c.parent_customer_id) ? c.parent_customer_id : c.id);
    const groups = new Map<number, any[]>();
    for (const c of contacts) {
      const id = customerIdOf(c);
      groups.set(id, [...(groups.get(id) || []), c]);
    }
    const ranked = [...groups.entries()].map(([customerId, members]) => ({
      customerId,
      members,
      commercial: members.some((m: any) => m.type === "commercial" || !!(m.company_name || "").trim()),
      hasZip: members.some((m: any) => !!(m.address?.zipcode || "").trim()),
    })).sort((a, b) =>
      Number(b.commercial) - Number(a.commercial) ||
      Number(b.hasZip) - Number(a.hasZip) ||
      b.members.length - a.members.length ||
      a.customerId - b.customerId
    );
    const best = ranked[0];
    // Repräsentant: bevorzugt der Kunden-Datensatz selbst. Ist nur ein
    // Ansprechpartner dabei, löst der Aufrufer über parentCustomerId auf.
    const rep = best.members.find((c: any) => Number(c.id) === best.customerId && !c.is_contact_person)
      || best.members.find((c: any) => !c.is_contact_person)
      || best.members[0];
    const displayName =
      rep.full_name || rep.company_name || [rep.first_name, rep.last_name].filter(Boolean).join(" ") || "";
    const address = rep.address ? {
      street: rep.address.street || undefined,
      city: rep.address.city || undefined,
      zipcode: rep.address.zipcode || undefined,
    } : undefined;
    return { id: rep.id, isContactPerson: !!rep.is_contact_person, parentCustomerId: rep.parent_customer_id || 0, displayName, address, domain, candidateCount: ranked.length };
  } catch (e) {
    console.warn("heroMatchByDomain failed", e);
    return null;
  }
}

async function heroCreateContact(apiKey: string, signup: NonNullable<FormData["signupData"]>, email: string, source = INQUIRY_VARIANTS.fahrzeug.source): Promise<{ id: number } | { error: string }> {
  const hasCompany = !!signup.companyName?.trim();
  const contact: any = {
    type: hasCompany ? "commercial" : "private",
    is_contact_person: !hasCompany,
    first_name: signup.firstName || null,
    last_name: signup.lastName,
    company_name: signup.companyName || null,
    company_legal_form: signup.legalForm || null,
    title: signup.salutation || null,
    email,
    phone_home: signup.phone || null,
    phone_mobile: signup.mobile || null,
    category: "customer",
    source,
  };
  if (signup.street || signup.zip || signup.city) {
    contact.address = {
      street: signup.street || null,
      zip: signup.zip || null,
      city: signup.city || null,
    };
  }
  const mutation = `
    mutation Create($contact: CustomerInput, $findExisting: Boolean) {
      create_contact(contact: $contact, findExisting: $findExisting) { id }
    }
  `;
  try {
    const resp = await fetch(HERO_GRAPHQL_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({ query: mutation, variables: { contact, findExisting: true } }),
    });
    const data = await resp.json();
    if (data.errors?.length) return { error: data.errors.map((e: any) => e.message).join("; ") };
    const id = data?.data?.create_contact?.id;
    if (!id) return { error: "Keine ID in HERO-Antwort" };
    return { id: parseInt(String(id), 10) };
  } catch (e: any) {
    return { error: e.message || String(e) };
  }
}

// HERO Lead API endpoint - much simpler than GraphQL create_project_match.
// HERO docs: https://support.hero-software.de/.../Lead-API
// This single endpoint handles email matching, customer creation if needed,
// and project creation in one shot. We use it instead of the GraphQL path
// because GraphQL create_project_match requires internal IDs we don't
// reliably know and threw "InvalidPrimaryKeyException" with various combos.
const HERO_LEAD_URL = "https://login.hero-software.de/api/v1/Projects/create";

// Measure short code: shows up in HERO project numbers as e.g. "WER-1640".
// We use "WER" (Werbetechnik) since it's the only Gewerk this account has.
const HERO_MEASURE_SHORT = "WER";

// HERO measure ID for "Werbetechnik" (the only Gewerk this account uses).
// Discovered by inspecting WER-1640 in HERO.
const HERO_MEASURE_ID = 6619;

async function heroCreateProjectGraphQL(apiKey: string, opts: {
  customerId: number;
  partnerNotes: string;
  address: { street?: string; city?: string; zipcode?: string };
  projectTitle?: string;
}): Promise<{ id: number; nr: string } | { error: string; raw?: any }> {
  // For existing HERO contacts. Lead-API can't be used here because it
  // creates a new contact even when the email matches. We build the
  // mutation exactly as HERO docs prescribe: nested project.{customer_id,
  // measure_id, address}. The address is required - omitting it triggers
  // an InvalidPrimaryKeyException with a misleading error message.
  const projectMatch: any = {
    partner_notes: opts.partnerNotes,
    project: {
      customer_id: opts.customerId,
      measure_id: HERO_MEASURE_ID,
      address: {
        street: opts.address.street || "",
        city: opts.address.city || "",
        zipcode: opts.address.zipcode || "",
      },
    },
  };
  // The project NAME in HERO is `name` — that's the field shown as the
  // project's title in the UI. `project_title` is computed by HERO from
  // project_nr + address ("-1849 | --, --, --") and silently ignores what we
  // write, which is why vehicle projects used to show up unnamed. We set both:
  // `name` is the one that actually sticks.
  if (opts.projectTitle) {
    projectMatch.name = opts.projectTitle;
    projectMatch.project_title = opts.projectTitle;
  }
  const mutation = `
    mutation CreateProject($project_match: ProjectMatchInput) {
      create_project_match(project_match: $project_match) { id project_nr }
    }
  `;
  try {
    const resp = await fetch(HERO_GRAPHQL_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({ query: mutation, variables: { project_match: projectMatch } }),
    });
    const data = await resp.json();
    if (data.errors?.length) {
      return {
        error: data.errors.map((e: any) => e.message).join("; "),
        raw: data.errors,
      };
    }
    const created = data?.data?.create_project_match;
    if (!created?.id) return { error: "Keine ID in HERO-Antwort: " + JSON.stringify(data?.data) };
    return { id: parseInt(String(created.id), 10), nr: created.project_nr || "" };
  } catch (e: any) {
    return { error: e.message || String(e) };
  }
}

async function heroCreateProjectViaLeadAPI(apiKey: string, opts: {
  email: string;
  signupData?: FormData["signupData"];
  partnerNotes?: string;
  projectTitle?: string;
  source?: string;
}): Promise<{ id: number | null; nr: string; ok: boolean; raw: any }> {
  // Used only for new leads (HERO didn't recognize the email). For
  // existing contacts we use heroCreateProjectGraphQL instead, since
  // Lead API would create a duplicate contact.
  const customer: any = { email: opts.email };
  let address: any = null;
  if (opts.signupData) {
    if (opts.signupData.salutation) customer.title = opts.signupData.salutation;
    if (opts.signupData.firstName) customer.first_name = opts.signupData.firstName;
    if (opts.signupData.lastName) customer.last_name = opts.signupData.lastName;
    if (opts.signupData.companyName) customer.company_name = opts.signupData.companyName;
    if (opts.signupData.phone) customer.phone_home = opts.signupData.phone;
    if (opts.signupData.mobile) customer.phone_mobile = opts.signupData.mobile;
    if (opts.signupData.street || opts.signupData.zip || opts.signupData.city) {
      address = {
        street: opts.signupData.street || "",
        city: opts.signupData.city || "",
        zipcode: opts.signupData.zip || "",
        country_code: "DE",
      };
    }
  }

  const payload: any = {
    measure: HERO_MEASURE_SHORT,
    customer,
    project_match: {
      partner_source: opts.source || INQUIRY_VARIANTS.fahrzeug.source,
      partner_notes: opts.partnerNotes || INQUIRY_VARIANTS.fahrzeug.defaultNotes,
    },
  };
  if (address) payload.address = address;

  try {
    const resp = await fetch(HERO_LEAD_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Accept": "application/json",
        "Authorization": `Bearer ${apiKey}`,
      },
      body: JSON.stringify(payload),
    });
    const data = await resp.json();
    // Lead API responds with { status: "success", id: <project.id> } on
    // success. The returned id is the HERO-internal project.id (the
    // inner Project record), NOT the project_match.id that we need for
    // partner URLs (/partner/Projects/view/<id>) or for the upload/notes
    // mutations later. So we look up the project_match via the project
    // id immediately after creation.
    if (data?.status !== "success") {
      return { id: null, nr: "", ok: false, raw: data };
    }
    const projId = data?.id ?? data?.project?.id ?? data?.project_id ?? null;
    const heroInternalId = projId ? parseInt(String(projId), 10) : null;
    if (!heroInternalId) {
      return { id: null, nr: "", ok: false, raw: data };
    }

    // Look up the project_match for this project.id. There should be
    // exactly one for our partner. We fetch a few of the latest
    // project_matches and find the one whose inner project.id matches.
    let projectMatchId: number | null = null;
    try {
      const lookupQuery = `
        query Lookup($projectIds: [Int]) {
          project_matches(project_ids: $projectIds) {
            id
            project_nr
            project { id }
          }
        }
      `;
      const lookupResp = await fetch(HERO_GRAPHQL_URL, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
        body: JSON.stringify({ query: lookupQuery, variables: { projectIds: [heroInternalId] } }),
      });
      const lookupData = await lookupResp.json();
      const matches = lookupData?.data?.project_matches || [];
      // Prefer the match whose project.id we asked for
      const exactMatch = matches.find((m: any) => Number(m?.project?.id) === heroInternalId);
      const chosen = exactMatch || matches[0];
      if (chosen?.id) {
        projectMatchId = parseInt(String(chosen.id), 10);
      }
    } catch (e) {
      console.warn("project_match lookup after Lead create failed", e);
    }

    // Fallback: if the lookup failed (e.g. project_ids arg not supported
    // by this HERO instance), pull the most recent project_matches for
    // our partner and pick the one matching our project.id.
    if (!projectMatchId) {
      try {
        const fallbackQuery = `query { project_matches(orderBy: "id") { id project { id } } }`;
        const fb = await fetch(HERO_GRAPHQL_URL, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
          body: JSON.stringify({ query: fallbackQuery }),
        });
        const fbData = await fb.json();
        const all = fbData?.data?.project_matches || [];
        // Find by project.id - if id sorting was descending, our just-
        // created match is in the first few entries.
        const hit = all.find((m: any) => Number(m?.project?.id) === heroInternalId);
        if (hit?.id) {
          projectMatchId = parseInt(String(hit.id), 10);
        }
      } catch (e) {
        console.warn("project_match fallback lookup failed", e);
      }
    }

    if (!projectMatchId) {
      // Last resort: return the Lead-API id as-is (old behavior).
      // The partner URL will likely 404, but at least we don't lose
      // the project entirely.
      projectMatchId = heroInternalId;
    }

    // Lead API doesn't accept the project name; set it afterwards via
    // update_project_match. IMPORTANT: the field that actually shows up as the
    // project name in HERO is `name`. `project_title` is derived by HERO from
    // project_nr + address ("-1849 | --, --, --") and ignores writes — setting
    // only that one was why vehicle projects stayed unnamed. We write `name`
    // and read it back to verify.
    let titleUpdate: any = null;
    if (projectMatchId && opts.projectTitle) {
      try {
        const updateMutation = `
          mutation Upd($pm: ProjectMatchInput) {
            update_project_match(project_match: $pm) { id name project_title }
          }
        `;
        const upResp = await fetch(HERO_GRAPHQL_URL, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
          body: JSON.stringify({
            query: updateMutation,
            variables: { pm: { id: projectMatchId, name: opts.projectTitle, project_title: opts.projectTitle } },
          }),
        });
        const upData = await upResp.json();
        if (upData.errors?.length) {
          titleUpdate = { ok: false, error: upData.errors.map((e: any) => e.message).join("; ") };
          console.warn("project name update returned errors", titleUpdate.error);
        } else {
          const savedName = upData?.data?.update_project_match?.name;
          titleUpdate = { ok: savedName === opts.projectTitle, name: savedName, wanted: opts.projectTitle };
          if (!titleUpdate.ok) console.warn("project name not applied by HERO", titleUpdate);
        }
      } catch (e: any) {
        titleUpdate = { ok: false, error: e.message || String(e) };
        console.warn("project name update failed", e);
      }
    }

    return { id: projectMatchId, nr: "", ok: true, raw: data, titleUpdate };
  } catch (e: any) {
    return { id: null, nr: "", ok: false, raw: { error: e.message || String(e) } };
  }
}

async function heroFetchProjectNr(apiKey: string, projectMatchId: number): Promise<string> {
  // The Lead API doesn't return the project number it assigned, only the
  // internal project_match id. Pull project_nr in a second call so we
  // can surface it as the app's project number.
  const query = `query($ids: [Int]) { project_matches(ids: $ids) { id project_nr } }`;
  try {
    const resp = await fetch(HERO_GRAPHQL_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({ query, variables: { ids: [projectMatchId] } }),
    });
    const data = await resp.json();
    return data?.data?.project_matches?.[0]?.project_nr || "";
  } catch (e) {
    console.warn("heroFetchProjectNr failed", e);
    return "";
  }
}

async function heroUploadImage(apiKey: string, projectMatchId: number, imageBlob: Blob, filename: string): Promise<{ ok: boolean; error?: string }> {
  // Two-step: REST upload to get UUID, then GraphQL upload_image mutation
  try {
    const form = new FormData();
    form.append("file", imageBlob, filename);
    const upResp = await fetch(HERO_UPLOAD_URL, {
      method: "POST",
      headers: { "x-auth-token": apiKey },
      body: form,
    });
    if (!upResp.ok) return { ok: false, error: `Upload HTTP ${upResp.status}` };
    const upText = await upResp.text();
    let uuid: string | undefined;
    try {
      const j = JSON.parse(upText);
      uuid = j.uuid ?? j.data?.uuid ?? j.file_upload_uuid;
    } catch {}
    if (!uuid) return { ok: false, error: "Keine UUID in Upload-Antwort" };

    const mutation = `
      mutation Assign($targetId: Int!, $uuid: String!) {
        upload_image(target: project_match, target_id: $targetId, file_upload_uuid: $uuid) { id }
      }
    `;
    const r = await fetch(HERO_GRAPHQL_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({ query: mutation, variables: { targetId: projectMatchId, uuid } }),
    });
    const data = await r.json();
    if (data.errors?.length) return { ok: false, error: data.errors.map((e: any) => e.message).join("; ") };
    return { ok: true };
  } catch (e: any) {
    return { ok: false, error: e.message || String(e) };
  }
}

// ---- Helpers ----

function dataUrlToBlob(dataUrl: string): Blob {
  const m = /^data:([^;]+);base64,(.*)$/.exec(dataUrl);
  if (!m) return new Blob([dataUrl]);
  const bytes = atob(m[2]);
  const arr = new Uint8Array(bytes.length);
  for (let i = 0; i < bytes.length; i++) arr[i] = bytes.charCodeAt(i);
  return new Blob([arr], { type: m[1] });
}

async function sendNotificationEmail(opts: {
  resendApiKey: string;
  email: string;
  vehicleFields: Record<string, string>;
  fieldLabels: Record<string, string>;
  signupData?: FormData["signupData"];
  imageCount: number;
  projectId: string;
  projectNumber: string;
  heroProjectId: number | null;
  heroError: string | null;
  kind: InquiryKind;
  subjectSuffix: string;
  customerName: string;
  domainMatch: { domain: string; candidateCount: number } | null;
}) {
  const variant = INQUIRY_VARIANTS[opts.kind];
  // Matched only via the company domain: the sender's own address is not in
  // HERO yet, so say which customer we picked and whether there were others.
  const domainBlock = opts.domainMatch
    ? `<p style="background:#fff3cd;padding:12px;border-radius:6px;color:#856404">Zugeordnet über die Domain <strong>@${escapeHtml(opts.domainMatch.domain)}</strong> zu <strong>${escapeHtml(opts.customerName || "Bestandskunde")}</strong>. Die Adresse ${escapeHtml(opts.email)} selbst ist in HERO noch nicht hinterlegt.${opts.domainMatch.candidateCount > 1 ? ` Unter dieser Domain gibt es ${opts.domainMatch.candidateCount} HERO-Kunden – bitte Zuordnung prüfen.` : ""}</p>`
    : "";
  const fieldRows = Object.entries(opts.vehicleFields)
    .filter(([_, v]) => v && v.trim())
    .map(([k, v]) => `<tr><td style="padding:4px 12px 4px 0;color:#666">${opts.fieldLabels[k] || k}</td><td>${escapeHtml(v)}</td></tr>`)
    .join("");

  const signupBlock = opts.signupData
    ? `<h3 style="margin-top:24px">Neukunde</h3>
       <table>
         ${row("Anrede", opts.signupData.salutation)}
         ${row("Vorname", opts.signupData.firstName)}
         ${row("Nachname", opts.signupData.lastName)}
         ${row("Firma", opts.signupData.companyName)}
         ${row("Rechtsform", opts.signupData.legalForm)}
         ${row("Telefon", opts.signupData.phone)}
         ${row("Mobil", opts.signupData.mobile)}
         ${row("Straße", opts.signupData.street)}
         ${row("PLZ", opts.signupData.zip)}
         ${row("Ort", opts.signupData.city)}
       </table>`
    : "";

  const heroBlock = opts.heroProjectId
    ? `<p style="color:#0a0;margin-top:16px">✓ HERO-Projekt angelegt: <a href="https://login.hero-software.de/partner/Projects/view/${opts.heroProjectId}" style="color:#1976d2">Projekt in HERO öffnen</a> (ID ${opts.heroProjectId})</p>`
    : opts.heroError
    ? `<p style="background:#fff3cd;padding:12px;border-radius:6px;color:#856404">⚠ HERO-Anlage fehlgeschlagen: ${escapeHtml(opts.heroError)}<br>App-Projekt wurde trotzdem angelegt.</p>`
    : "";

  const html = `
    <div style="font-family:Arial,sans-serif;max-width:600px;margin:0 auto;padding:20px;color:#333">
      <h2 style="color:#1976d2">${variant.mailHeading}</h2>
      <p><strong>${escapeHtml(opts.email)}</strong> hat eine Anfrage über das Formular gesendet.</p>
      ${variant.mailNextStep ? `<p style="background:#e3f2fd;padding:12px;border-radius:6px">${escapeHtml(variant.mailNextStep)}</p>` : ""}
      ${domainBlock}
      ${heroBlock}
      <h3 style="margin-top:24px">Projekt</h3>
      <table>
        ${row("Projektnummer", opts.projectNumber)}
        ${row("Bilder", String(opts.imageCount))}
      </table>
      <h3 style="margin-top:24px">Fahrzeug-Daten</h3>
      <table>${fieldRows}</table>
      ${signupBlock}
      <p style="margin-top:24px;color:#666;font-size:12px">Diese Mail wurde automatisch generiert von Captfix.</p>
    </div>
  `;

  await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${opts.resendApiKey}` },
    body: JSON.stringify({
      from: variant.mailFrom,
      to: ["info@slwerbung.de"],
      // Reply-To routes "Reply" clicks to the actual sender of the
      // inquiry, so the team can respond directly to the customer
      // without copy-pasting addresses.
      reply_to: opts.email,
      subject: `${variant.mailSubject}: ${opts.subjectSuffix}`,
      html,
    }),
  });
}

function row(label: string, value: any): string {
  if (!value) return "";
  return `<tr><td style="padding:4px 12px 4px 0;color:#666">${label}</td><td>${escapeHtml(String(value))}</td></tr>`;
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!));
}

// ---- Main handler ----

serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") return new Response("Method not allowed", { status: 405, headers: corsHeaders });

  try {
    const supabase = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
    const body: any = await req.json();

    // Debug mode: send { "_debug": "measures" | "project_types" | "existing", "id"?: N }
    // Returns raw HERO data without any side effects. Helps figure out
    // schema details when create_project_match returns generic errors.
    if (body._debug) {
      const { data: cfg } = await supabase.from("app_config").select("value").eq("key", "hero_api_key").maybeSingle();
      const apiKey = cfg?.value;
      if (!apiKey) return new Response(JSON.stringify({ error: "No HERO key" }), { status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" } });

      let q = "";
      let vars: any = {};
      if (body._debug === "existing") {
        const id = body.id;
        if (!id) return new Response(JSON.stringify({ error: "Pass id" }), { status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" } });
        q = `query($ids: [Int]) { project_matches(ids: $ids) { id project_nr project_title partner_source current_project_match_status_id type_id partner_id created project { id customer_id measure_id address { street city zipcode } } } }`;
        vars = { ids: [parseInt(String(id), 10)] };
      } else if (body._debug === "measures") {
        q = `query { measures { id name } }`;
      } else if (body._debug === "project_types") {
        q = `query { project_types { id name steps { id name } } }`;
      } else if (body._debug === "project_types_simple") {
        // project_types without steps - in case "steps" isn't the right
        // sub-field name in this account.
        q = `query { project_types { id name } }`;
      } else if (body._debug === "project_match_full") {
        // Full WER-1640 project_match including all status/step refs - so
        // we can replicate them exactly when creating new projects.
        const id = body.id;
        if (!id) return new Response(JSON.stringify({ error: "Pass id" }), { status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" } });
        q = `query($ids: [Int]) { project_matches(ids: $ids) { id project_nr type_id current_project_match_status_id partner_id project { id customer_id measure_id current_project_status_id } } }`;
        vars = { ids: [parseInt(String(id), 10)] };
      } else if (body._debug === "create_test") {
        // Try creating a project with different field combinations to
        // narrow down which one HERO accepts. body.variant picks one:
        // - "minimal":     just project_title + project.customer_id
        // - "no_measure":  drop measure_id
        // - "with_address": include a dummy address object
        // - "as_match":    customer_id at top level (old broken style, sanity check)
        const variant = body.variant || "minimal";
        const customerId = body.customer_id || 1095708;

        let projectMatch: any;
        if (variant === "minimal") {
          projectMatch = {
            project_title: "Debug-Test minimal",
            project: { customer_id: customerId },
          };
        } else if (variant === "no_measure") {
          projectMatch = {
            project_title: "Debug-Test no_measure",
            project: { customer_id: customerId },
          };
        } else if (variant === "with_address") {
          projectMatch = {
            project_title: "Debug-Test with_address",
            project: {
              customer_id: customerId,
              measure_id: 6619,
              address: { street: "Test 1", city: "Stuttgart", zipcode: "70173" },
            },
          };
        } else if (variant === "as_match") {
          projectMatch = {
            project_title: "Debug-Test as_match",
            customer_id: customerId,
          };
        } else if (variant === "with_measure") {
          projectMatch = {
            project_title: "Debug-Test with_measure",
            project: {
              customer_id: customerId,
              measure_id: 6619,
            },
          };
        } else {
          return new Response(JSON.stringify({ error: "Unknown variant" }), { status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" } });
        }

        q = `mutation T($pm: ProjectMatchInput) { create_project_match(project_match: $pm) { id project_nr } }`;
        vars = { pm: projectMatch };
      } else if (body._debug === "schema") {
        // List all root query fields so we can find the right names
        // for measures/gewerke and project_types in this HERO instance.
        q = `query { __schema { queryType { fields { name args { name } } } } }`;
      } else if (body._debug === "contact") {
        // Inspect a single contact's full data structure - we need this
        // to find the actual customer_id that HERO expects in the project
        // creation mutation. The contact's own id might not be it.
        const id = body.id;
        if (!id) return new Response(JSON.stringify({ error: "Pass id" }), { status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" } });
        q = `query($ids: [Int]) { contacts(ids: $ids) { id full_name company_name email is_contact_person parent_customer_id type } }`;
        vars = { ids: [parseInt(String(id), 10)] };
      } else if (body._debug === "contact_type") {
        // Introspect Contact type to see all its fields - maybe there's
        // a customer_id distinct from id.
        q = `query { __type(name: "Contact") { name fields { name type { name kind ofType { name } } } } }`;
      } else if (body._debug === "project_input") {
        // Schema for the inner ProjectInput - lets us see what customer_id
        // is supposed to refer to (Customer? Contact?)
        q = `query { __type(name: "ProjectInput") { name inputFields { name type { name kind ofType { name } } } } }`;
      } else if (body._debug === "project_full") {
        // Fetch the existing project's full data including its customer
        // record - maybe there's a Customer entity nested under Project.
        const id = body.id;
        if (!id) return new Response(JSON.stringify({ error: "Pass id" }), { status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" } });
        q = `query($ids: [Int]) { project_matches(ids: $ids) { id project { id customer_id customer { id full_name company_name email type } } } }`;
        vars = { ids: [parseInt(String(id), 10)] };
      } else if (body._debug === "customer_input") {
        // Look at CustomerInput shape - we use this in create_contact and
        // the field naming might give clues.
        q = `query { __type(name: "Customer") { name fields { name type { name kind ofType { name } } } } }`;
      } else {
        return new Response(JSON.stringify({ error: "Unknown _debug mode. Use existing|measures|project_types" }), { status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" } });
      }

      const r = await fetch(HERO_GRAPHQL_URL, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
        body: JSON.stringify({ query: q, variables: vars }),
      });
      const text = await r.text();
      return new Response(text, { status: 200, headers: { ...corsHeaders, "Content-Type": "application/json" } });
    }

    // Honeypot - bots tend to fill all fields
    if (body.website) {
      return new Response(JSON.stringify({ ok: true }), { headers: { ...corsHeaders, "Content-Type": "application/json" } });
    }

    // Basic validation
    if (!body.email?.trim() || !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(body.email.trim())) {
      return new Response(JSON.stringify({ ok: false, error: "Ungültige E-Mail-Adresse" }), {
        status: 400,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    const kind: InquiryKind = body.inquiryType === "wohnmobil_reparatur" ? "wohnmobil_reparatur" : "fahrzeug";
    const variant = INQUIRY_VARIANTS[kind];

    // Read config: HERO from app_config, Resend from edge function secrets.
    // The Resend key lives in env (Deno.env) because that matches the
    // existing submit-new-customer pattern - both functions can share the
    // same RESEND_API_KEY secret without duplicating it in the database.
    const { data: configRows } = await supabase
      .from("app_config")
      .select("key, value")
      .in("key", ["hero_api_key", "hero_enabled"]);
    const cfg = new Map((configRows || []).map((r: any) => [r.key, r.value]));
    const heroApiKey = cfg.get("hero_api_key");
    const heroEnabled = cfg.get("hero_enabled") === "true" && !!heroApiKey;
    const resendApiKey = Deno.env.get("RESEND_API_KEY");

    // Read vehicle field labels for the notification email
    const { data: fieldConfigs } = await supabase
      .from("vehicle_field_config")
      .select("field_key, field_label")
      .eq("is_active", true);
    const fieldLabels: Record<string, string> = {};
    (fieldConfigs || []).forEach((f: any) => { fieldLabels[f.field_key] = f.field_label; });

    // Repair form: map the three fixed fields onto vehicle_field_config keys
    // (matched by label, so admin renames/re-keys don't break it). From here
    // on everything downstream reads body.vehicleFields as usual.
    if (kind === "wohnmobil_reparatur") {
      const rf = body.repairFields || {};
      const mapped: Record<string, string> = {};
      for (const def of REPAIR_FIELD_DEFS) {
        const val = String(rf[def.name] ?? "").trim().slice(0, 200);
        const cfgHit = (fieldConfigs || []).find((f: any) => {
          const l = String(f.field_label || "").toLowerCase();
          return def.aliases.some(a => l.includes(a));
        });
        const key = cfgHit?.field_key || `wm_${def.name}`;
        if (!cfgHit) fieldLabels[key] = def.label;
        if (val) mapped[key] = val;
      }
      if (!rf.kennzeichen?.trim() || !rf.hersteller?.trim() || !rf.modell?.trim()) {
        return new Response(JSON.stringify({ ok: false, error: "Bitte Kennzeichen, Hersteller und Modell angeben" }), {
          status: 400,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }
      body.vehicleFields = mapped;
    }

    // ---- HERO contact match (just for "needs_signup" detection) ----
    // We still match the email up-front: if HERO doesn't know the address
    // and the form hasn't collected signup details, we ask the user for
    // them. The actual project creation goes through the Lead API which
    // handles match-or-create internally - but it would still create an
    // empty contact if we didn't pre-collect the name etc.
    let heroError: string | null = null;
    let heroCustomerName: string = "";
    let heroCustomerAddress: { street?: string; city?: string; zipcode?: string } | undefined;
    let heroCustomerIdForProject: number | null = null;
    let foundExistingContact = false;
    // Set when the customer was matched only via the email domain - the
    // notification mail flags it so the team can double-check.
    let domainMatchInfo: { domain: string; candidateCount: number } | null = null;
    const debug: any = {};

    if (heroEnabled) {
      let match = await heroSearchContactByEmail(heroApiKey, body.email.trim());
      // Kein exakter Treffer? Dann über die Firmen-Domain (@firma.de) versuchen,
      // damit z. B. max@firma.de auch ohne exakt hinterlegte Adresse dem
      // bestehenden Kunden „firma.de" zugeordnet wird statt neu angelegt.
      if (!match) {
        const domainMatch = await heroMatchByDomain(heroApiKey, body.email.trim());
        if (domainMatch) {
          match = domainMatch;
          domainMatchInfo = { domain: domainMatch.domain, candidateCount: domainMatch.candidateCount };
          debug.heroDomainMatch = { id: domainMatch.id, customerId: domainMatch.parentCustomerId || domainMatch.id, displayName: domainMatch.displayName, candidates: domainMatch.candidateCount };
        }
      }
      debug.heroSearch = match ? { id: match.id, isContactPerson: match.isContactPerson, parentCustomerId: match.parentCustomerId, displayName: match.displayName, hasAddress: !!match.address?.zipcode, viaDomain: !!debug.heroDomainMatch } : null;
      if (match) {
        foundExistingContact = true;
        // Display name + address + project linkage: parent company > the
        // matched contact. The parent record holds the canonical address
        // and is what HERO expects as customer_id for project_match.
        if (match.isContactPerson && match.parentCustomerId) {
          const parent = await heroFetchContact(heroApiKey, match.parentCustomerId);
          debug.heroParent = parent;
          heroCustomerName = parent?.displayName || match.displayName;
          heroCustomerAddress = parent?.address || match.address;
          heroCustomerIdForProject = match.parentCustomerId;
        } else {
          heroCustomerName = match.displayName;
          heroCustomerAddress = match.address;
          heroCustomerIdForProject = match.id;
        }
      } else {
        // No HERO match - we need signup data so the Lead API can create
        // a usable customer record (otherwise it'd just have an email).
        if (!body.signupData?.lastName) {
          return new Response(JSON.stringify({ ok: false, needs_signup: true }), {
            status: 200,
            headers: { ...corsHeaders, "Content-Type": "application/json" },
          });
        }
      }
    }

    // Fallback display name from signup data if HERO didn't give us one
    const displayCustomerName = heroCustomerName || (body.signupData
      ? [body.signupData.firstName, body.signupData.lastName].filter(Boolean).join(" ") ||
        body.signupData.companyName ||
        ""
      : "");

    // ---- Create HERO project: hybrid approach ----
    // Existing HERO contact -> use GraphQL create_project_match so we
    //   reuse the contact instead of duplicating it. Lead API would create
    //   a new contact even when the email matches, which is wrong.
    // New contact (no HERO match) -> use Lead API. It handles contact
    //   creation + project creation in one go and is HERO's intended
    //   path for web-form leads.
    let heroProjectId: number | null = null;
    let projectNumber: string = "";

    // Compute the project title from form values: prefer Kennzeichen,
    // fall back to Hersteller. Computed OUTSIDE the heroEnabled block so
    // the local Captfix project can use it as its display name even when
    // HERO is disabled. We match against both field_key and field_label
    // (lowercased) so an admin rename doesn't break detection.
    const pickField = (...needles: string[]): string => {
      for (const [key, val] of Object.entries(body.vehicleFields || {})) {
        if (!val || !String(val).trim()) continue;
        const label = (fieldLabels[key] || "").toLowerCase();
        const k = key.toLowerCase();
        if (needles.some(n => label.includes(n) || k.includes(n))) return String(val).trim();
      }
      return "";
    };
    // Project name in HERO = Modellbezeichnung + Kennzeichen, e.g.
    // "VW Transporter WN-VS 1519". Each part is looked up by label/key with
    // common aliases so an admin rename doesn't break it; empty parts are
    // simply skipped.
    const kennzeichen = pickField("kennzeichen", "nummernschild", "kennz", "amtliches");
    const marke = pickField("hersteller", "marke", "fabrikat");
    const bezeichnung = pickField("fahrzeugbezeichnung", "bezeichnung", "modell", "model", "typ");
    const baseTitle = [marke, bezeichnung, kennzeichen].filter(Boolean).join(" ").trim();
    const projectTitle = baseTitle && variant.titlePrefix ? `${variant.titlePrefix} ${baseTitle}` : baseTitle;
    debug.projectTitle = projectTitle;
    debug.titleParts = { kennzeichen, marke, bezeichnung };
    debug.fieldLabels = fieldLabels;

    if (heroEnabled) {
      const fieldDescriptions = Object.entries(body.vehicleFields || {})
        .filter(([_, v]) => v && String(v).trim())
        .map(([k, v]) => `${fieldLabels[k] || k}: ${v}`)
        .join("\n");
      const partnerNotes = `${variant.defaultNotes} von ${body.email.trim()}.\n\n${fieldDescriptions}`
        + (variant.mailNextStep ? `\n\n${variant.mailNextStep}` : "");

      if (foundExistingContact && heroCustomerIdForProject && heroCustomerAddress?.zipcode) {
        // GraphQL path: existing contact, use stored address
        const result = await heroCreateProjectGraphQL(heroApiKey, {
          customerId: heroCustomerIdForProject,
          partnerNotes,
          address: heroCustomerAddress,
          projectTitle,
        });
        debug.heroCreateProject = "error" in result
          ? { path: "graphql", ok: false, error: result.error, raw: (result as any).raw }
          : { path: "graphql", ok: true, id: result.id, nr: result.nr };
        if ("error" in result) {
          heroError = `Projekt-Anlage (GraphQL): ${result.error}`;
        } else {
          heroProjectId = result.id;
          projectNumber = result.nr;
        }
      } else if (!foundExistingContact && body.signupData) {
        // Lead-API path: new lead with signup data
        const result = await heroCreateProjectViaLeadAPI(heroApiKey, {
          email: body.email.trim(),
          signupData: body.signupData,
          partnerNotes,
          projectTitle,
          source: variant.source,
        });
        debug.heroCreateProject = { path: "lead", ok: result.ok, id: result.id, raw: result.raw, titleUpdate: (result as any).titleUpdate };
        if (!result.ok) {
          heroError = `Projekt-Anlage (Lead): ${JSON.stringify(result.raw)}`;
        } else {
          heroProjectId = result.id;
          if (heroProjectId) {
            projectNumber = await heroFetchProjectNr(heroApiKey, heroProjectId);
            debug.heroProjectNr = projectNumber;
          }
        }
      } else {
        // Edge case: existing contact found but no address available.
        // We could ask the user to type one, but that breaks the flow
        // for the common case. Instead we surface a clear error and
        // fall back to local-only project creation.
        heroError = foundExistingContact
          ? "Existierender HERO-Kontakt hat keine PLZ - keine Projekt-Anlage möglich"
          : "Keine HERO-Anbindung möglich (weder bekannter Kontakt noch Neukundendaten)";
        debug.heroCreateProject = { skipped: true, reason: heroError };
      }
    }

    // Fallback project number when HERO is off or failed.
    if (!projectNumber) {
      const { data: latestProjects } = await supabase
        .from("projects")
        .select("project_number")
        .ilike("project_number", "WER-%")
        .order("project_number", { ascending: false })
        .limit(50);
      let nextNumber = 1;
      for (const p of latestProjects || []) {
        const m = /^WER-(\d+)/.exec(p.project_number);
        if (m) {
          const n = parseInt(m[1], 10);
          if (n >= nextNumber) nextNumber = n + 1;
        }
      }
      projectNumber = `WER-${nextNumber}`;
    }

    // ---- Create app project ----
    const newProjectId = crypto.randomUUID();

    const customFields: Record<string, string> = {};
    if (heroProjectId) {
      customFields.__hero_project_id = String(heroProjectId);
      customFields.__hero_project_nr = projectNumber;
    }
    // Store the actual customer name in custom_fields so we don't lose
    // it - the customer_name column is repurposed as the display name
    // (Kennzeichen) for vehicle projects.
    if (displayCustomerName) {
      customFields.__customer_name = displayCustomerName;
    }

    // The Projects list shows customer_name as the project's headline.
    // For vehicle inquiries the useful headline is the Kennzeichen (the
    // license plate), not the customer - so we use projectTitle here and
    // fall back to the customer name if for some reason no plate was
    // captured.
    const displayName = projectTitle || displayCustomerName || null;

    const { data: project, error: projError } = await supabase
      .from("projects")
      .insert({
        id: newProjectId,
        user_id: newProjectId,
        employee_id: null,
        project_number: projectNumber,
        project_type: "fahrzeugbeschriftung",
        customer_name: displayName,
        custom_fields: customFields,
      })
      .select()
      .single();

    if (projError || !project) {
      return new Response(JSON.stringify({ ok: false, error: "Projekt-Anlage fehlgeschlagen: " + (projError?.message || "unknown") }), {
        status: 500,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    // ---- Vehicle field values ----
    const fieldRows = Object.entries(body.vehicleFields || {})
      .filter(([_, v]) => v && v.trim())
      .map(([k, v]) => ({ project_id: project.id, field_key: k, value: v }));
    if (fieldRows.length) {
      await supabase.from("vehicle_field_values").insert(fieldRows);
    }

    // ---- Image upload ----
    const uploadedImagePaths: string[] = [];
    for (let i = 0; i < (body.images || []).length; i++) {
      const img = body.images[i];
      try {
        const blob = dataUrlToBlob(img.dataUrl);
        const ext = img.filename.match(/\.[^.]+$/)?.[0] || ".jpg";
        const path = `vehicle-images/${project.id}/${crypto.randomUUID()}${ext}`;
        const { error: upErr } = await createFileStore(supabase).put(path, blob, blob.type || "image/jpeg");
        if (upErr) {
          console.warn(`Image ${i} upload failed:`, upErr);
          continue;
        }
        await supabase.from("vehicle_images").insert({
          project_id: project.id,
          storage_path: path,
          uploaded_by: "Kunde",
        });
        uploadedImagePaths.push(path);

        // Mirror to HERO
        if (heroEnabled && heroProjectId) {
          const heroResult = await heroUploadImage(heroApiKey, heroProjectId, blob, `${variant.heroImagePrefix}-${img.filename}`);
          if (!heroResult.ok) console.warn("HERO image upload failed:", heroResult.error);
        }
      } catch (e: any) {
        console.warn(`Image ${i} processing error:`, e.message);
      }
    }

    // ---- Notification email ----
    if (resendApiKey) {
      try {
        await sendNotificationEmail({
          resendApiKey,
          email: body.email.trim(),
          vehicleFields: body.vehicleFields,
          fieldLabels,
          signupData: body.signupData,
          imageCount: uploadedImagePaths.length,
          projectId: project.id,
          projectNumber,
          heroProjectId,
          heroError,
          kind,
          subjectSuffix: kind === "wohnmobil_reparatur" ? (projectTitle || body.email.trim()) : body.email.trim(),
          customerName: displayCustomerName,
          domainMatch: domainMatchInfo,
        });
      } catch (e) {
        console.warn("Email notification failed:", e);
      }
    }

    // Automation-Trigger: Fahrzeuganfrage bzw. Wohnmobil-Reparatur abgeschickt. Best-effort, server-
    // seitig über die geteilte Dispatch-Logik (HERO-Key bleibt am Server).
    // Läuft erst nachdem das HERO-Projekt feststeht, damit heroProjectId passt.
    try {
      await dispatchAutomations(supabase, variant.automationTrigger, {
        projectId: project.id,
        heroProjectId,
      });
    } catch (e) {
      console.warn("Automation dispatch failed:", e);
    }

    return new Response(
      JSON.stringify({
        ok: true,
        project_id: project.id,
        project_number: projectNumber,
        hero_project_id: heroProjectId,
        hero_error: heroError,
        // Diagnostics: helps us see end-to-end status on the client when
        // logs are inaccessible. Safe to expose - no secrets, only public
        // status flags.
        debug: {
          ...debug,
          heroEnabled,
          resendApiKeyPresent: !!resendApiKey,
          customerName: displayCustomerName,
        },
      }),
      { headers: { ...corsHeaders, "Content-Type": "application/json" } }
    );
  } catch (e: any) {
    console.error("submit-vehicle-request critical:", e);
    return new Response(JSON.stringify({ ok: false, error: e.message || String(e) }), {
      status: 500,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  }
});
