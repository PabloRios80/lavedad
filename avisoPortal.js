// ============================================================================
// avisoPortal.js — Aviso automático de acceso al Portal del Afiliado
// ----------------------------------------------------------------------------
// Se dispara cuando el médico cierra el Día Preventivo. Antes de avisar, revisa
// el cierre con reglas de seguridad; si algo no cuadra, lo RETIENE para que un
// humano lo resuelva. El email nunca lleva datos clínicos.
//
// Modo (variable AVISO_PORTAL_MODO):
//   apagado     -> no hace nada (default)
//   simulacion  -> decide y registra qué haría, sin crear claves ni mandar mails
//   activo      -> genera el link de activación personal y envía el email
//   cola        -> registra los avisos (cierres, pedidos) pero NO envía nada; todo queda
//                  esperando y sale cuando se pasa a "activo" (útil para el fin de semana)
//
// Cola y tope diario:
//   - Solo se procesan los avisos con autorizado=true (los que crea el cierre del médico
//     desde ahora, los que carga el administrador como "pedidos de acceso" y los que se
//     liberan del backlog). Los avisos viejos quedan en espera.
//   - Se envían como máximo AVISO_MAX_DIARIO mails por día (default 100). Sale primero lo
//     que tiene prioridad (pedidos de acceso) y después lo más antiguo.
//   - El médico puede pausar el envío al cerrar: queda retenido para la coordinación.
// ============================================================================
const crypto = require("crypto");
const axios = require("axios");
const bcrypt = require("bcryptjs");

const MAX_INTENTOS = 3;
const MODO = () => (process.env.AVISO_PORTAL_MODO || "apagado").toLowerCase();
const PORTAL_URL = () =>
  process.env.PORTAL_URL || "https://portal.diapreventivoiapos.com/";
// Freno de pruebas: si AVISO_DNI_PERMITIDOS tiene DNIs, SOLO esos se procesan.
// Los demás quedan intactos (estado "pendiente") y salen cuando se quite la variable.
const PERMITIDOS = () =>
  (process.env.AVISO_DNI_PERMITIDOS || "")
    .split(",")
    .map((s) => normDni(s))
    .filter(Boolean);

// Tope de mails por día (plan gratuito de Resend = 100).
const MAX_DIARIO = () => {
  const n = parseInt(process.env.AVISO_MAX_DIARIO || "100", 10);
  return Number.isInteger(n) && n > 0 ? n : 100;
};

const EXCLUIDOS = () =>
  (process.env.AVISO_DNI_EXCLUIDOS || "12884070")
    .split(",")
    .map((s) => normDni(s))
    .filter(Boolean);

// ── Utilidades ──────────────────────────────────────────────────────────────
function normDni(d) {
  return String(d || "").replace(/\D/g, "").replace(/^0+/, "");
}
function variantesDni(d) {
  const s = String(d || "").trim();
  const n = normDni(s);
  return [...new Set([s, n, n.padStart(8, "0"), n.padStart(7, "0")])].filter(Boolean);
}
function hoyAR() {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Argentina/Buenos_Aires",
  }).format(new Date());
}
function norm(v) {
  return String(v == null ? "" : v)
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .trim();
}
function escHtml(s) {
  return String(s || "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

const VACIOS = new Set(["", "-", "no aplica", "no se realiza", "null"]);
const esVacio = (v) => VACIOS.has(norm(v));
const esPositivo = (v) => /^(positivo|reactivo|patologico|detectable|alterado|anormal|se verifica)/.test(norm(v));
const esNegativo = (v) => /^(negativo|normal|no reactivo|no detectable)/.test(norm(v));
const esPendiente = (v) => norm(v).startsWith("pendiente");

// [columna del resultado, columna de la observación del médico, nombre]
const SENSIBLES = [
  ["vih", "obs_vih", "VIH"],
  ["hepatitis_b", "obs_hepatitis_b", "Hepatitis B"],
  ["hepatitis_c", "obs_hepatitis_c", "Hepatitis C"],
  ["its", "obs_its", "ITS"],
  ["vdrl", "obs_vdrl", "VDRL"],
  ["chagas", "obs_chagas", "Chagas"],
];
const HALLAZGOS = [
  ["cancer_cervico_hpv", "obs_hpv", "HPV"],
  ["cancer_cervico_pap", "obs_pap", "PAP"],
  ["somf", "obs_somf", "SOMF"],
  ["cancer_mama_mamografia", "obs_mamografia", "Mamografía"],
  ["cancer_mama_eco_mamaria", "obs_eco_mamaria", "Eco mamaria"],
  ["cancer_colon_colonoscopia", "obs_colonoscopia", "Colonoscopía"],
  ["prostata_psa", "obs_psa", "PSA"],
  ["erc", "obs_erc", "ERC"],
  ["osteoporosis", "obs_osteoporosis", "Osteoporosis"],
  ["aneurisma_aorta", "obs_aneurisma_aorta", "Aneurisma de aorta"],
];
// Grupos de estudios. Un resultado positivo/patológico en un grupo "retenido" NO sale
// por mail: queda para que lo decida el administrador (entrega con contención / derivación).
// Se configura con AVISO_RETENER_GRUPOS (separado por comas). Por defecto: infecciosos,
// oncologico y tamizaje. "otros" (ERC, osteoporosis, aneurisma) sale por mail salvo que se agregue.
const GRUPOS_ESTUDIOS = {
  infecciosos: ["vih", "hepatitis_b", "hepatitis_c", "its", "vdrl", "chagas"],
  oncologico: ["cancer_cervico_pap", "cancer_mama_mamografia", "cancer_mama_eco_mamaria", "cancer_colon_colonoscopia", "prostata_psa"],
  tamizaje: [],
  // SOMF positivo NO retiene (criterio de coordinación, dic 2026): el mail es solo el aviso de acceso.
  otros: ["erc", "osteoporosis", "aneurisma_aorta", "somf", "cancer_cervico_hpv"],
};
const GRUPOS_RETENIDOS = () =>
  (process.env.AVISO_RETENER_GRUPOS || "infecciosos,oncologico,tamizaje")
    .split(",").map((g) => g.trim().toLowerCase()).filter((g) => GRUPOS_ESTUDIOS[g]);
const CLINICOS_EXTRA = [
  "presion_arterial", "imc", "diabetes", "dislipemias", "tabaco",
  "actividad_fisica", "alimentacion_saludable", "depresion", "agudeza_visual",
];

const NEGACION = /\b(no|sin|descart\w*|ausencia de|ni)\s+(\w+\s+){0,2}(positiv\w*|reactiv\w*|patolog\w*|alterad\w*|anormal\w*)/g;
const PALABRAS_POSITIVAS = /(positiv|reactiv|patolog|alterad|anormal)/;
const PALABRAS_NORMALES = /\b(normal|negativ|sin hallazgos|descart)/;
const GROSERIAS = /\b(mierda|puta|puto|pelotud\w*|boludo\w*|idiota|carajo|forro|hdp|conchudo\w*|imbecil)\b/;
const PLACEHOLDER = /^(prueba|test|asdf+|xxx+|\.+|-+|ok ok|aaa+)$/;

// ── Revisión del cierre ─────────────────────────────────────────────────────
// Devuelve { ok, manual: [...], reevaluable: [...] }
//  manual       -> requiere que una persona lo resuelva (no se reintenta solo)
//  reevaluable  -> se vuelve a evaluar solo más tarde (ej. estudio pendiente)
// Palabras clave para reconocer, en excepciones_practicas, la práctica de cada campo
const CLAVES_EXCEPCION = {
  cancer_cervico_hpv: ["hpv"], cancer_cervico_pap: ["papanicolau"], somf: ["somf", "sangre oculta"],
  cancer_mama_mamografia: ["mamograf"], cancer_mama_eco_mamaria: ["mamaria"],
  cancer_colon_colonoscopia: ["colonoscop", "vcc"], prostata_psa: ["psa", "prostatico"],
  osteoporosis: ["densitometr"], aneurisma_aorta: ["abdominal"], erc: ["creatinina", "filtrado"],
  vih: ["vih"], hepatitis_b: ["hepatitis b"], hepatitis_c: ["hepatitis c"], vdrl: ["vdrl"], chagas: ["chagas"],
};

function evaluarCierre(f, excepciones = []) {
  const manual = [];
  const excep = excepciones.map((e) => norm(e));
  const tieneExcepcion = (campo) =>
    (CLAVES_EXCEPCION[campo] || []).some((k) => excep.some((e) => e.includes(k)));
  const reevaluable = [];
  const todos = [...SENSIBLES, ...HALLAZGOS];

  // 1) Positivos en grupos sensibles: los decide el administrador, no sale por email automático.
  const retenidos = GRUPOS_RETENIDOS();
  for (const [campo, , nombre] of todos) {
    const grupo = Object.keys(GRUPOS_ESTUDIOS).find((g) => GRUPOS_ESTUDIOS[g].includes(campo));
    if (retenidos.includes(grupo) && esPositivo(f[campo])) {
      manual.push(
        grupo === "infecciosos"
          ? `${nombre} positivo: entregar el resultado con contención del equipo`
          : `${nombre} positivo/patológico: lo decide el administrador`
      );
    }
  }

  // 2) Hallazgo patológico sin indicación escrita por el médico.
  //    (SOMF queda afuera: la colonoscopía se sugiere después del cierre.)
  for (const [campo, obsCampo, nombre] of HALLAZGOS) {
    if (campo === "somf" || campo === "cancer_cervico_hpv") continue;
    if (esPositivo(f[campo]) && norm(f[obsCampo]).length < 10) {
      manual.push(`${nombre} patológico sin indicación del médico`);
    }
  }

  // 3) Contradicción entre el valor y la observación.
  for (const [campo, obsCampo, nombre] of todos) {
    const obs = norm(f[obsCampo]);
    if (!obs) continue;
    if (esNegativo(f[campo])) {
      const sinNeg = obs.replace(NEGACION, " ");
      if (PALABRAS_POSITIVAS.test(sinNeg)) manual.push(`${nombre}: el valor es normal/negativo pero la observación sugiere un hallazgo`);
    } else if (esPositivo(f[campo]) && PALABRAS_NORMALES.test(obs)) {
      manual.push(`${nombre}: el valor es positivo/patológico pero la observación dice normal/negativo`);
    }
  }

  // 4) Estudios pendientes -> se reevalúa solo.
  for (const [campo, , nombre] of todos) {
    // Pendiente con excepción aprobada por Coordinación = no se hizo a propósito: no retiene.
    // La colonoscopía no se pide para el cierre (es posterior): pendiente no retiene.
    if (["cancer_colon_colonoscopia", "cancer_cervico_pap", "cancer_mama_eco_mamaria"].includes(campo)) continue;
    if (esPendiente(f[campo]) && !tieneExcepcion(campo)) reevaluable.push(`${nombre} pendiente`);
  }

  // 5) Incoherencias de sexo.
  const sexo = norm(f.sexo);
  const esM = sexo.startsWith("m");
  const esF = sexo.startsWith("f");
  if (!esM && !esF) manual.push("Sexo sin dato o no interpretable");
  const ginecologicos = ["cancer_cervico_hpv", "cancer_cervico_pap", "cancer_mama_mamografia", "cancer_mama_eco_mamaria"];
  if (esM && ginecologicos.some((c) => !esVacio(f[c]) && !esPendiente(f[c]))) {
    manual.push("Estudio ginecológico/mamario cargado a un paciente masculino: revisar el sexo");
  }
  if (esF && !esVacio(f.prostata_psa) && !esPendiente(f.prostata_psa)) {
    manual.push("PSA cargado a una paciente femenina: revisar el sexo");
  }

  // 6) Texto sospechoso en observaciones.
  for (const [k, v] of Object.entries(f)) {
    if (!k.startsWith("obs_") || !v) continue;
    const t = norm(v);
    if (GROSERIAS.test(t) || PLACEHOLDER.test(t)) {
      manual.push(`Texto sospechoso en ${k}`);
      break;
    }
  }

  // 7) Cierre casi vacío.
  const cargados = [...todos.map((x) => x[0]), ...CLINICOS_EXTRA].filter((c) => !esVacio(f[c]));
  if (cargados.length < 5) manual.push(`Cierre con muy pocos datos clínicos (${cargados.length})`);

  // 8) Menores: el aviso va al responsable, no se manda automático.
  const edad = parseInt(f.edad, 10);
  if (!Number.isNaN(edad) && edad < 18) manual.push("Menor de edad: avisar al responsable");

  return { ok: manual.length === 0 && reevaluable.length === 0, manual, reevaluable };
}

// ── Datos de contacto ───────────────────────────────────────────────────────
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

async function buscarEmail(supabase, dni) {
  const vars = variantesDni(dni);
  const fuentes = ["contactos_afiliados", "historial_hoja_de_vida", "afiliados", "tablero_dia", "turnos"];
  for (const tabla of fuentes) {
    try {
      const { data } = await supabase.from(tabla).select("email").in("dni", vars).not("email", "is", null).limit(5);
      const ok = (data || []).map((r) => String(r.email || "").trim().toLowerCase()).find((e) => EMAIL_RE.test(e));
      if (ok) return ok;
    } catch (e) {
      /* si una fuente falla, probamos la siguiente */
    }
  }
  return null;
}

async function buscarNombre(supabase, dni) {
  try {
    const { data } = await supabase.from("afiliados").select("nombre").in("dni", variantesDni(dni)).limit(1);
    const n = data && data[0] && String(data[0].nombre || "").trim();
    if (n) return n.split(/\s+/)[0].charAt(0).toUpperCase() + n.split(/\s+/)[0].slice(1).toLowerCase();
  } catch (e) { /* sin nombre: saludo genérico */ }
  return null;
}

async function ultimaFilaCierre(supabase, dni) {
  const { data, error } = await supabase
    .from("historial_dia_preventivo")
    .select("*")
    .in("dni", variantesDni(dni))
    .eq("estado_registro", "activo")
    .order("created_at", { ascending: false })
    .limit(1);
  if (error) throw error;
  return data && data[0] ? data[0] : null;
}

// ── Email ───────────────────────────────────────────────────────────────────
const ACTIVACION_DIAS = 7;
function armarEmail({ nombre, dni, linkActivacion }) {
  const base = String(PORTAL_URL()).replace(/\/+$/, "");
  const url = base + "/";
  const logo = base + "/images/logo_iapos.png";
  const urlOlvide = base + "/?olvide=1";
  const WA = "https://wa.me/5493424071702";
  const MAIL = "diapreventivoiapos@diapreventivo.com";
  const nom = nombre ? escHtml(nombre) : "";
  const saludo = nom ? `&iexcl;Felicitaciones, ${nom}!` : "&iexcl;Felicitaciones!";

  const bloqueAcceso = linkActivacion
    ? `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:20px 0;background:#eff6ff;border:1px solid #bfdbfe;border-radius:10px">
         <tr><td style="padding:18px 20px;font-size:16px;color:#1f2937">
           <div style="font-size:13px;color:#1e3a8a;font-weight:bold;text-transform:uppercase;letter-spacing:.5px;margin-bottom:10px">Activ&aacute; tu acceso</div>
           Para entrar por primera vez, <b>cre&aacute; tu clave personal</b>: te lleva menos de un minuto.
           <div style="font-size:14px;color:#4b5563;margin-top:10px">Tu usuario va a ser tu <b>DNI</b> (${escHtml(dni)}). El link es personal, sirve <b>una sola vez</b> y vence a los ${ACTIVACION_DIAS} d&iacute;as.</div>
         </td></tr></table>`
    : `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:20px 0;background:#eff6ff;border:1px solid #bfdbfe;border-radius:10px">
         <tr><td style="padding:18px 20px;font-size:16px;color:#1f2937">
           Ingres&aacute; con tu <b>DNI</b> y la <b>clave que ya ten&eacute;s</b>.
           <div style="font-size:14px;color:#4b5563;margin-top:10px">&iquest;No la record&aacute;s? <a href="${urlOlvide}" style="color:#1e40af;font-weight:bold">Ped&iacute; una clave nueva ac&aacute;</a>.</div>
         </td></tr></table>`;
  const urlBoton = linkActivacion || url;
  const textoBoton = linkActivacion ? "Activar mi acceso" : "Ingresar a mi portal";

  const html = `<!DOCTYPE html><html lang="es"><body style="margin:0;padding:0;background:#f3f4f6">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f3f4f6"><tr><td align="center" style="padding:24px 12px">
<table role="presentation" width="600" cellpadding="0" cellspacing="0" style="max-width:600px;width:100%;background:#ffffff;border-radius:12px;overflow:hidden;font-family:Arial,Helvetica,sans-serif;color:#1f2937;line-height:1.5">
  <tr><td bgcolor="#1e40af" style="background:#1e40af;background:linear-gradient(90deg,#2563eb,#1e40af);padding:18px 24px">
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr>
      <td align="left"><img src="${logo}" alt="IAPOS" height="44" style="display:block;height:44px;border:0"></td>
      <td align="right" style="color:#ffffff;font-size:16px;font-weight:bold">D&iacute;a Preventivo</td>
    </tr></table>
  </td></tr>
  <tr><td style="padding:28px 28px 8px">
    <h1 style="margin:0 0 14px;font-size:26px;color:#1e40af">${saludo}</h1>
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#ecfdf5;border-left:5px solid #10b981;border-radius:6px">
      <tr><td style="padding:14px 16px;font-size:16px;color:#065f46">
        <b>Te felicitamos por haberte hecho el D&iacute;a Preventivo.</b> Cuidar tu salud a tiempo es una de las mejores decisiones que pod&eacute;s tomar.
      </td></tr></table>
    <p style="font-size:16px;margin:18px 0 0">Tu m&eacute;dico preventivista ya cerr&oacute; tu D&iacute;a Preventivo. En tu <b>Portal Personal de Salud</b> ten&eacute;s disponibles <b>tus resultados y las recomendaciones de tu m&eacute;dico</b>, para consultarlos cuando quieras.</p>
    ${bloqueAcceso}
    <table role="presentation" cellpadding="0" cellspacing="0" style="margin:22px 0"><tr><td bgcolor="#2563eb" style="background:#2563eb;border-radius:8px">
      <a href="${urlBoton}" style="display:inline-block;padding:14px 28px;color:#ffffff;font-size:16px;font-weight:bold;text-decoration:none">${textoBoton}</a>
    </td></tr></table>
  </td></tr>
  <tr><td style="padding:0 28px 24px">
    <p style="font-size:13px;color:#6b7280;margin:0 0 10px">&#128274; Este mensaje no incluye resultados: tu informaci&oacute;n de salud solo se muestra al ingresar con tu clave. Si no esper&aacute;bamos este mensaje, ignoralo.</p>
    <p style="font-size:13px;color:#6b7280;margin:0">&iquest;Necesit&aacute;s ayuda? Escribinos por <a href="${WA}" style="color:#1e40af">WhatsApp</a> o a <a href="mailto:${MAIL}" style="color:#1e40af">${MAIL}</a>.</p>
  </td></tr>
  <tr><td bgcolor="#eff6ff" style="background:#eff6ff;padding:14px 28px;font-size:12px;color:#6b7280;text-align:center">Programa D&iacute;a Preventivo IAPOS &middot; Santa Fe</td>
  </tr>
</table></td></tr></table></body></html>`;

  const tN = nombre ? `Felicitaciones, ${nombre}!` : "Felicitaciones!";
  const text = `${tN}\n\nTe felicitamos por haberte hecho el Día Preventivo. Tu médico preventivista ya lo cerró: en tu Portal Personal de Salud tenés disponibles tus resultados y las recomendaciones de tu médico.\n\nPortal: ${url}\n\n` +
    (linkActivacion
      ? `Para entrar por primera vez, creá tu clave personal (menos de un minuto). Tu usuario va a ser tu DNI: ${dni}\nActivá tu acceso acá: ${linkActivacion}\nEl link es personal, sirve una sola vez y vence a los ${ACTIVACION_DIAS} días.\n\n`
      : `Ingresá con tu DNI y la clave que ya tenés. Si no la recordás, pedí una nueva acá: ${urlOlvide}\n\n`) +
    `Este mensaje no incluye resultados. Ayuda: ${WA} o ${MAIL}\nPrograma Día Preventivo IAPOS.`;
  return { subject: "Tu Portal Personal de Salud ya está disponible - Día Preventivo IAPOS", html, text };
}

async function enviarEmail({ to, subject, html, text, idem }) {
  if (!process.env.RESEND_API_KEY || !process.env.AVISO_FROM) {
    throw new Error("Faltan RESEND_API_KEY o AVISO_FROM");
  }
  await axios.post(
    "https://api.resend.com/emails",
    { from: process.env.AVISO_FROM, to: [to], subject, html, text },
    { headers: { Authorization: `Bearer ${process.env.RESEND_API_KEY}`, "Idempotency-Key": idem }, timeout: 15000 },
  );
}

// ── Tope diario ─────────────────────────────────────────────────────────────
async function enviadosHoy(supabase) {
  const desde = new Date(`${hoyAR()}T00:00:00-03:00`).toISOString();
  const { count, error } = await supabase
    .from("avisos_portal").select("id", { count: "exact", head: true })
    .eq("estado", "enviado").gte("enviado_en", desde);
  if (error) throw error;
  return count || 0;
}
// Solo se procesa lo autorizado (cierres nuevos, pedidos, backlog liberado) o lo que un
// administrador liberó a mano. Lo demás espera.
const esElegible = (a) => a.autorizado === true || !!a.liberado_por;

// ── Proceso de un aviso ─────────────────────────────────────────────────────
const enProceso = new Set();

async function marcar(supabase, id, campos) {
  const { error } = await supabase.from("avisos_portal").update(campos).eq("id", id);
  if (error) console.error("Aviso portal: no se pudo actualizar el aviso", id, error.message);
}

async function procesarAviso(supabase, aviso, opts = {}) {
  const modo = MODO();
  if (modo === "apagado" || modo === "cola" || enProceso.has(aviso.id)) return;
  enProceso.add(aviso.id);
  try {
    const permitidos = PERMITIDOS();
    // Modo prueba: no se toca nada fuera de la lista, salvo los pedidos con prioridad
    // (los carga a mano el administrador).
    if (permitidos.length && !permitidos.includes(normDni(aviso.dni)) && !(aviso.prioridad > 0)) return;
    if (!esElegible(aviso)) return; // backlog: espera hasta que lo autoricen
    if (EXCLUIDOS().includes(normDni(aviso.dni))) {
      return await marcar(supabase, aviso.id, { estado: "retenido", motivo_retencion: "DNI de prueba (excluido)" });
    }

    const fila = await ultimaFilaCierre(supabase, aviso.dni);
    if (!fila) {
      return await marcar(supabase, aviso.id, { estado: "retenido", motivo_retencion: "PENDIENTE: no se encontró el cierre en el historial" });
    }

    const { data: exc } = await supabase
      .from("excepciones_practicas").select("descripcion_practica")
      .eq("dni", normDni(aviso.dni)).eq("estado", "aprobada");
    const ev = evaluarCierre(fila, (exc || []).map((x) => x.descripcion_practica));
    // Si un administrador liberó este aviso, su decisión reemplaza a los controles automáticos.
    if (!ev.ok && !aviso.liberado_por) {
      const motivo = [...ev.manual, ...ev.reevaluable.map((m) => `PENDIENTE: ${m}`)].join(" | ");
      return await marcar(supabase, aviso.id, { estado: "retenido", motivo_retencion: motivo });
    }

    const emailManual = String(aviso.email_manual || "").trim().toLowerCase();
    const email = EMAIL_RE.test(emailManual) ? emailManual : await buscarEmail(supabase, aviso.dni);
    if (!email) return await marcar(supabase, aviso.id, { estado: "sin_email", motivo_retencion: null });

    // Acceso: quien ya eligió su propia clave solo recibe el recordatorio. Quien no, recibe un
    // LINK PERSONAL de activación (un solo uso, vence a los 7 días): el mail nunca lleva clave.
    const usuario = normDni(aviso.dni);
    const { data: acc } = await supabase
      .from("accesos_portal").select("dni,rol,provisoria").eq("dni", usuario).maybeSingle();
    const necesitaLink = !(acc && !acc.provisoria);

    if (modo === "simulacion") {
      return await marcar(supabase, aviso.id, {
        estado: "simulado", email,
        motivo_retencion: `SIMULACIÓN: enviaría ${necesitaLink ? "aviso con link de activación" : "aviso sin link (ya tiene acceso)"} a ${email}`,
      });
    }

    // Tope diario: si ya se mandaron todos los de hoy, queda pendiente para mañana.
    if ((await enviadosHoy(supabase)) >= MAX_DIARIO()) return;

    let linkActivacion = null;
    if (necesitaLink) {
      const token = crypto.randomBytes(24).toString("base64url");
      const ahora = new Date().toISOString();
      await supabase.from("activaciones_portal").update({ vence_en: ahora }).eq("dni", usuario).is("usado_en", null); // anula links previos
      const { error } = await supabase.from("activaciones_portal").insert({
        dni: usuario, aviso_id: aviso.id,
        token_hash: crypto.createHash("sha256").update(token).digest("hex"),
        vence_en: new Date(Date.now() + ACTIVACION_DIAS * 24 * 3600 * 1000).toISOString(),
      });
      if (error) throw new Error("No se pudo crear el link de activación: " + error.message);
      linkActivacion = `${String(PORTAL_URL()).replace(/\/+$/, "")}/activar.html#t=${token}`;
    }

    const nombre = opts.nombre || (await buscarNombre(supabase, aviso.dni));
    const mail = armarEmail({ nombre, dni: fila.dni || aviso.dni, linkActivacion });
    try {
      await enviarEmail({ to: email, ...mail, idem: `aviso-${aviso.id}-${aviso.intentos}-${aviso.liberado_en ? Date.parse(aviso.liberado_en) : 0}` });
      await marcar(supabase, aviso.id, {
        estado: "enviado", email, enviado_en: new Date().toISOString(),
        intentos: aviso.intentos + 1, error_detalle: null, motivo_retencion: null,
      });
      console.log(`📧 Aviso de portal enviado (DNI ${aviso.dni})`);
    } catch (e) {
      const det = e.response && e.response.data ? JSON.stringify(e.response.data) : e.message;
      await marcar(supabase, aviso.id, { estado: "error", email, intentos: aviso.intentos + 1, error_detalle: String(det).slice(0, 300) });
      console.error(`Aviso portal: fallo el envío (DNI ${aviso.dni}):`, String(det).slice(0, 200));
    }
  } catch (e) {
    console.error("Aviso portal: error procesando", aviso.id, e.message);
    await marcar(supabase, aviso.id, { estado: "error", intentos: (aviso.intentos || 0) + 1, error_detalle: String(e.message).slice(0, 300) });
  } finally {
    enProceso.delete(aviso.id);
  }
}

// ── API pública ─────────────────────────────────────────────────────────────
// Se llama justo después de guardar el cierre. Nunca debe romper el cierre.
// pausaMotivo: si el médico pausó el envío al cerrar, el aviso queda retenido para que lo
// revise la coordinación y no se manda nada.
async function programarAvisoPortal(supabase, { dni, nombre, pausaMotivo }) {
  if (MODO() === "apagado") return;
  const dniStr = String(dni || "").trim();
  if (!dniStr) return;
  const fila = { dni: dniStr, cierre_ref: `${normDni(dniStr)}_${hoyAR()}`, autorizado: true };
  if (pausaMotivo) {
    fila.estado = "retenido";
    fila.motivo_retencion = `Pausado por el médico para revisión de coordinación: ${String(pausaMotivo).slice(0, 200)} | lo decide el administrador`;
  }
  const { data, error } = await supabase
    .from("avisos_portal")
    .upsert(fila, { onConflict: "dni,cierre_ref", ignoreDuplicates: true })
    .select();
  if (error) throw error;
  if (!data || data.length === 0) return; // ya existía un aviso para este cierre
  if (pausaMotivo) return; // pausado: no se procesa
  await procesarAviso(supabase, data[0], { nombre });
}

// Barrido periódico: manda lo que está en cola (con prioridad primero), respeta el tope
// diario, reintenta errores y reevalúa los retenidos "pendientes".
async function procesarPendientes(supabase) {
  if (MODO() === "apagado" || MODO() === "cola") return { procesados: 0 };
  let n = 0;
  const permitidos = PERMITIDOS(); // modo prueba: el barrido solo mira estos DNIs (y los prioritarios)
  const restante = MAX_DIARIO() - (await enviadosHoy(supabase));
  if (restante <= 0) return { procesados: 0, tope: true };

  let qReint = supabase
    .from("avisos_portal").select("*").in("estado", ["pendiente", "error"]).lt("intentos", MAX_INTENTOS)
    .or("autorizado.eq.true,liberado_por.not.is.null");
  if (permitidos.length) qReint = qReint.or(`dni.in.(${permitidos.join(",")}),prioridad.gt.0`);
  const { data: reint } = await qReint
    .order("prioridad", { ascending: false }).order("creado_en", { ascending: true })
    .limit(Math.min(25, restante));
  for (const a of reint || []) { await procesarAviso(supabase, a); n++; }

  const desde = new Date(Date.now() - 45 * 24 * 3600 * 1000).toISOString();
  let qRet = supabase
    .from("avisos_portal").select("*").eq("estado", "retenido").ilike("motivo_retencion", "%PENDIENTE:%")
    .or("autorizado.eq.true,liberado_por.not.is.null")
    .gte("creado_en", desde);
  if (permitidos.length) qRet = qRet.or(`dni.in.(${permitidos.join(",")}),prioridad.gt.0`);
  const { data: ret } = await qRet.order("actualizado_en", { ascending: true }).limit(25);
  for (const a of ret || []) { await procesarAviso(supabase, a); n++; }
  return { procesados: n };
}

module.exports = { programarAvisoPortal, procesarPendientes, evaluarCierre, armarEmail, enviadosHoy };