// Supabase Edge Function "ai" — psychiatry ward AI intake & batch round (Google Gemini).
// Secret required: GEMINI_API_KEY (Supabase → Edge Functions → Secrets). Optional: GEMINI_MODEL.
// Only active ward doctors can call it.
import { createClient } from "npm:@supabase/supabase-js@2";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (b: unknown, status = 200) =>
  new Response(JSON.stringify(b), { status, headers: { ...cors, "Content-Type": "application/json" } });

// First model wins; the rest are fallbacks when a model is not available to this key/project.
const MODELS = [
  Deno.env.get("GEMINI_MODEL") || "gemini-3.8-flash",
  "gemini-helium",
  "gemini-3.6-flash",
];
const API = "https://generativelanguage.googleapis.com/v1beta/models";

const FREQS = ["OD","OD (morning)","ON (night)","BID","TID","QID","Every 12 h","Every 8 h","Every 6 h","PRN","STAT","Twice weekly","Weekly","Every 2 weeks","Every 3 weeks","Every 4 weeks","Every 3 months"];
const ROUTES = ["PO","SL","IM","IV","SC","PR (suppository)","Enema","Nasal","Transdermal","Topical","Oral solution"];
const RISK = ["None", "Low", "Moderate", "High"];
const SPECS = ["IM", "OBG", "PED", "NEU", "SUR", "ORT", "CAR", "CHE", "ENT", "OPH", "DER", "URO", "TOX", "ANE", "DEN", "OTH"];

const S = (description: string, values?: string[]) =>
  values ? { type: "STRING", description, enum: values } : { type: "STRING", description };
const A = (description: string) => ({ type: "ARRAY", items: S(description) });

const MED = {
  type: "OBJECT",
  properties: {
    name: S("Generic (INN) drug name in English; convert Egyptian brand names to generic"),
    strength: S("Strength per tablet/ampoule as a number string, e.g. '5'"),
    unit: S("mg, mcg, g, mL, IU…"),
    perDose: { type: "NUMBER", description: "Number of tablets/ampoules per dose; 1 if not stated" },
    frequency: S("One of: " + FREQS.join(", "), FREQS),
    route: S("One of: " + ROUTES.join(", "), ROUTES),
    beforeAdmission: { type: "BOOLEAN", description: "true if the patient was taking it before admission (home medication)" },
    note: S("Short note about the drug, empty string if none"),
  },
  required: ["name", "strength", "unit", "perDose", "frequency", "route", "beforeAdmission", "note"],
};

const INTAKE = {
  type: "OBJECT",
  properties: {
    name: S("Patient name or initials as written in the input"),
    age: S("Age as written in the input, empty string if not stated"),
    sex: S("Male or Female; leave out if not stated", ["Male", "Female"]),
    bed: S("Bed or room number if stated, else empty string"),
    fileNo: S("File number if stated, else empty string"),
    admissionType: S("Leave out if not stated", ["Voluntary", "Involuntary (MHA)", "Emergency / observation", "Court / forensic referral"]),
    diagnosis: S("Working diagnosis in English, ICD-11 / DSM-5-TR wording"),
    comorbidities: S("Other medical/psychiatric conditions, empty string if none stated"),
    allergies: S("Allergies, empty string if none stated"),
    currentSymptoms: S("History of presenting illness / current symptoms, concise English"),
    summary: S("One-line current status for the ward board"),
    labs: S("Vitals, labs and imaging found, with values"),
    risk: {
      type: "OBJECT",
      properties: {
        suicide: S("Suicide risk", RISK),
        violence: S("Violence risk", RISK),
        abscond: S("Absconding risk", RISK),
      },
      required: ["suicide", "violence", "abscond"],
    },
    meds: { type: "ARRAY", items: MED },
    redFlags: A("Urgent safety issue (e.g. suicidal plan, NMS signs, withdrawal seizures, abnormal labs)"),
    missing: A("Important data still missing for a psychiatric admission"),
  },
  required: ["name", "age", "bed", "fileNo", "diagnosis", "comorbidities", "allergies", "currentSymptoms", "summary", "labs", "risk", "meds", "redFlags", "missing"],
};

const BATCH = {
  type: "OBJECT",
  properties: {
    updates: {
      type: "ARRAY",
      items: {
        type: "OBJECT",
        properties: {
          caseId: S("id of the matching case from the case list; empty string if unsure"),
          patient: S("patient as mentioned in the input"),
          summary: S("Today's one-line status"),
          status: S("Leave out if not stated", ["worse", "static", "stable", "improving", "discharged"]),
          plan: S("Plan for today, empty string if none stated"),
          vitalsLabs: S("Vitals and labs mentioned, empty string if none"),
          medChanges: {
            type: "ARRAY",
            items: {
              type: "OBJECT",
              properties: {
                action: S("start, stop or change", ["start", "stop", "change"]),
                name: S("Generic (INN) drug name in English"),
                strength: S("Strength as a number string, e.g. '5'"),
                unit: S("mg, mcg, g, mL, IU…"),
                perDose: { type: "NUMBER", description: "Number of tablets/ampoules per dose; 1 if not stated" },
                frequency: S("One of: " + FREQS.join(", "), FREQS),
                route: S("One of: " + ROUTES.join(", "), ROUTES),
                note: S("Why it was started/stopped/changed, empty string if none"),
              },
              required: ["action", "name", "strength", "unit", "perDose", "frequency", "route", "note"],
            },
          },
          consult: {
            type: "OBJECT",
            properties: {
              specialty: S("Consult specialty; leave out if no consult was requested", SPECS),
              reason: S("Reason for the consult, empty string if none"),
            },
          },
        },
        required: ["caseId", "patient", "summary", "plan", "vitalsLabs", "medChanges"],
      },
    },
    unmatched: A("Input items that could not be matched to a case"),
  },
  required: ["updates", "unmatched"],
};

const SYSTEM = `You are a documentation assistant for a psychiatry & addiction inpatient ward in Egypt.
Doctors give you dictation, WhatsApp text, or photos of notes, drug charts, lab reports and scans, in Egyptian Arabic, English, or a mix.
Extract only what the input actually states. Never invent values; leave a field empty ("") or the list empty when it is not stated.
Egyptian doctors code-switch: they speak Arabic with English medical terms, and dictation often writes those English terms in Arabic letters (هيماتوريا = hematuria, ديليوجن = delusion, سوسايدال = suicidal, اوديتوري هالوسينيشن = auditory hallucination). Read them as the English terms. Keep every medical term, drug name, dose and number exactly as the doctor meant it; never paraphrase, re-translate or "correct" a clinical term. If a word is ambiguous, keep it as written and add it to "missing" as a question.
Write clinical text in concise English, but keep the patient's own quoted words in Arabic between quotes. Convert Egyptian trade names to generic names (e.g. Depakine → sodium valproate, Zolam → alprazolam, Parkinol → trihexyphenidyl).
Use frequencies exactly from this list: ${FREQS.join(", ")}. Use routes exactly from: ${ROUTES.join(", ")}.
Example: "هالوبيريدول ٥ مللي ٢ قرص كل ١٢ ساعة" → strength "5", unit "mg", perDose 2, frequency "Every 12 h", route "PO".`;

type Img = { media_type: string; data: string };

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return json({ error: "POST only" }, 405);
  const key = Deno.env.get("GEMINI_API_KEY");
  if (!key) return json({ error: "AI is not set up yet: the admin must add GEMINI_API_KEY in Supabase → Edge Functions → Secrets." }, 503);

  const sb = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_ANON_KEY") ?? req.headers.get("apikey") ?? "", {
    global: { headers: { Authorization: req.headers.get("Authorization") ?? "" } },
  });
  const { data: u } = await sb.auth.getUser();
  if (!u?.user) return json({ error: "Not signed in" }, 401);
  const { data: prof } = await sb.from("profiles").select("status").eq("id", u.user.id).maybeSingle();
  if (prof?.status !== "active") return json({ error: "Account not approved" }, 403);

  let body: { mode?: string; text?: string; images?: Img[]; cases?: unknown[] };
  try { body = await req.json(); } catch { return json({ error: "Bad JSON" }, 400); }
  const mode = body.mode === "batch" ? "batch" : "intake";
  const text = String(body.text ?? "").slice(0, 30000);
  const images = (body.images ?? []).slice(0, 8).filter((i) => /^image\/(jpeg|png|webp|heic|heif)$/.test(i.media_type));
  if (!text.trim() && !images.length) return json({ error: "Nothing to analyse" }, 400);

  const parts: Record<string, unknown>[] = images.map((i) => ({
    inline_data: { mime_type: i.media_type, data: i.data },
  }));
  const task = mode === "batch"
    ? `Ward round input for several patients. Match each item to a case from this list (id, name, bed, diagnosis):\n${JSON.stringify(body.cases ?? []).slice(0, 20000)}\nReturn one update per patient mentioned.`
    : "New admission. Extract the case sheet.";
  parts.push({ text: `${task}\n\nInput:\n${text || "(see images)"}` });

  const payload = {
    system_instruction: { parts: [{ text: SYSTEM }] },
    contents: [{ role: "user", parts }],
    generationConfig: {
      maxOutputTokens: 16384,
      // Extraction, not reasoning: keep thinking low so a case sheet comes back in seconds.
      thinkingConfig: { thinkingLevel: "low" },
      responseMimeType: "application/json",
      responseSchema: mode === "batch" ? BATCH : INTAKE,
    },
  };

  type GeminiReply = {
    candidates?: { content?: { parts?: { text?: string }[] }; finishReason?: string }[];
    promptFeedback?: { blockReason?: string };
    error?: { code?: number; status?: string; message?: string };
  };
  let res: Response | null = null;
  let data: GeminiReply | null = null;
  const tried: string[] = [];
  for (const model of MODELS) {
    tried.push(model);
    try {
      res = await fetch(`${API}/${model}:generateContent`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-goog-api-key": key },
        body: JSON.stringify(payload),
      });
    } catch (e) {
      return json({ error: "AI request failed: " + String((e as Error)?.message ?? e) }, 500);
    }
    data = await res.json().catch(() => null);
    if (res.ok) break;
    // Model not available to this key/project: try the next one.
    if (res.status === 404 || data?.error?.status === "NOT_FOUND") continue;
    break;
  }
  if (!res) return json({ error: "AI request failed" }, 500);

  if (!res.ok) {
    const status = data?.error?.status ?? "";
    if (status === "RESOURCE_EXHAUSTED" || res.status === 429) return json({ error: "AI is busy — try again in a minute." }, 429);
    if (status === "UNAUTHENTICATED" || status === "PERMISSION_DENIED" || status === "INVALID_ARGUMENT" || res.status === 401 || res.status === 403) {
      return json({ error: "The AI key is invalid — the admin should check GEMINI_API_KEY." }, 502);
    }
    return json({ error: "AI error: " + (data?.error?.message ?? res.statusText) + " (models tried: " + tried.join(", ") + ")" }, 502);
  }

  const cand = data?.candidates?.[0];
  if (!cand) {
    if (data?.promptFeedback?.blockReason) return json({ error: "The AI declined this input." }, 422);
    return json({ error: "The AI returned no answer — try again." }, 502);
  }
  if (["SAFETY", "PROHIBITED_CONTENT", "RECITATION", "BLOCKLIST"].includes(cand.finishReason ?? "")) {
    return json({ error: "The AI declined this input." }, 422);
  }
  const out = (cand.content?.parts ?? []).map((p) => p.text ?? "").join("");
  if (cand.finishReason === "MAX_TOKENS" || !out.trim()) {
    return json({ error: "The AI reply was incomplete — try a shorter input." }, 502);
  }
  try {
    return json({ mode, result: JSON.parse(out) });
  } catch {
    return json({ error: "The AI reply was not valid JSON — try again." }, 502);
  }
});
