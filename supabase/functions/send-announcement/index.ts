// ════════════════════════════════════════════════════════════════
// ENOSCRIGNO — Edge Function: send-announcement
//
// Invia (via Resend) una comunicazione libera a tutti gli utenti
// registrati — pensata per "creare attività" (annunci di nuove
// funzioni, ringraziamenti, novità) senza dover ogni volta costruire
// una Edge Function dedicata: oggetto e corpo HTML arrivano dal
// pannello Admin → Comunicazioni, con {{NOME}} come segnaposto per il
// nome di battesimo del destinatario (sostituito per ciascuno, "" se
// il profilo non ha un nome).
//
// Solo admin (stesso controllo is_admin delle altre funzioni admin-
// only). Due modalità:
//   - test_only: true  → invia una sola copia all'indirizzo
//     dell'admin stesso, per vedere il risultato prima di spedire a
//     tutti.
//   - altrimenti        → recupera tutte le email da auth.users
//     (tramite l'Admin API, service role — profiles non ha una
//     colonna email) e invia una email per destinatario (mai tutti
//     nello stesso campo "to", per non esporre gli indirizzi altrui).
//
// Nessun sistema di disiscrizione dedicato (non esiste ancora una
// mailing list vera e propria): l'email stessa invita a rispondere se
// non si desidera più ricevere comunicazioni di questo tipo.
// ════════════════════════════════════════════════════════════════

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

const RESEND_API_KEY = Deno.env.get('RESEND_API_KEY')!;
const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!;
const SERVICE_ROLE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;

const FROM_ADDRESS = 'Enoscrigno <noreply@enoscrigno.it>';
const ADMIN_NOTIFICATION_EMAIL = 'enoscrigno@gmail.com';
const MAX_SUBJECT_LEN = 200;
const MAX_HTML_LEN = 20000;
// Tenuto cauto per non sforare i limiti di invio di Resend su un piano
// base — con le dimensioni attuali della base utenti è ampiamente
// sufficiente, e si può rilanciare se qualche invio fallisce.
const MAX_RECIPIENTS = 2000;

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
};

async function notifyAdminError(fn: string, err: unknown) {
  try {
    await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${RESEND_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        from: FROM_ADDRESS,
        to: [ADMIN_NOTIFICATION_EMAIL],
        subject: `Errore in ${fn} — Enoscrigno`,
        html: `<p style="font-family:Arial,sans-serif">Errore imprevisto nella Edge Function <b>${fn}</b>:</p><pre style="white-space:pre-wrap;font-size:12px;background:#f5f5f5;padding:12px;border-radius:8px">${String(err instanceof Error ? err.stack || err.message : err).slice(0, 2000)}</pre>`,
      }),
    });
  } catch {}
}

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  });
}

function firstName(fullName: string | null | undefined): string {
  return (fullName || '').trim().split(/\s+/)[0] || '';
}
// {{SALUTO}} è un saluto "intero" (es. "Ciao Mario,") invece del solo nome,
// per non lasciare un "Ciao ," rotto nei rari casi senza nome in profilo.
function salutoFor(fullName: string | null | undefined): string {
  const n = firstName(fullName);
  return n ? `Ciao ${n},` : 'Ciao,';
}
function personalize(template: string, fullName: string | null | undefined): string {
  return template.replaceAll('{{NOME}}', firstName(fullName)).replaceAll('{{SALUTO}}', salutoFor(fullName));
}

async function sendOne(to: string, subject: string, html: string) {
  const resp = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { 'Authorization': `Bearer ${RESEND_API_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ from: FROM_ADDRESS, to: [to], subject, html }),
  });
  return resp.ok;
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders });
  }

  try {
    const authHeader = req.headers.get('Authorization') || '';
    const token = authHeader.replace('Bearer ', '');
    if (!token) return json({ error: 'auth', message: 'Devi essere autenticato' }, 401);

    const sbAdmin = createClient(SUPABASE_URL, SERVICE_ROLE_KEY);
    const { data: userData, error: userErr } = await sbAdmin.auth.getUser(token);
    if (userErr || !userData?.user) return json({ error: 'auth', message: 'Sessione non valida' }, 401);

    const { data: adminProfile } = await sbAdmin.from('profiles').select('is_admin, full_name').eq('id', userData.user.id).maybeSingle();
    if (!adminProfile?.is_admin) return json({ error: 'forbidden', message: 'Solo un admin può usare questa funzione' }, 403);

    const body = await req.json().catch(() => ({}));
    const subject = (body?.subject || '').toString().trim().slice(0, MAX_SUBJECT_LEN);
    const htmlTemplate = (body?.html || '').toString().trim().slice(0, MAX_HTML_LEN);
    const testOnly = body?.test_only === true;
    if (!subject || !htmlTemplate) return json({ error: 'bad_request', message: 'Oggetto e corpo email sono obbligatori' }, 400);

    if (testOnly) {
      const ok = await sendOne(userData.user.email!, `[PROVA] ${subject}`, personalize(htmlTemplate, adminProfile?.full_name));
      if (!ok) return json({ error: 'send_failed', message: 'Invio di prova non riuscito' }, 502);
      return json({ data: { sent: 1, failed: 0, test: true } });
    }

    // profiles non ha una colonna email: le email vivono solo in
    // auth.users, recuperabili solo con l'Admin API (service role).
    // listUsers() è paginata (50 alla volta di default) — iteriamo finché
    // una pagina torna vuota o si supera MAX_RECIPIENTS per sicurezza.
    type Recipient = { id: string; email: string };
    const recipients: Recipient[] = [];
    let page = 1;
    while (recipients.length < MAX_RECIPIENTS) {
      const { data: pageData, error: listErr } = await sbAdmin.auth.admin.listUsers({ page, perPage: 200 });
      if (listErr) return json({ error: 'list_users_failed', message: listErr.message }, 500);
      const users = pageData?.users || [];
      if (!users.length) break;
      for (const u of users) { if (u.email) recipients.push({ id: u.id, email: u.email }); }
      if (users.length < 200) break;
      page++;
    }
    if (!recipients.length) return json({ error: 'no_recipients', message: 'Nessun utente trovato' }, 200);

    const { data: profileRows } = await sbAdmin.from('profiles').select('id, full_name').in('id', recipients.map(r => r.id));
    const nameById = Object.fromEntries((profileRows || []).map(p => [p.id, p.full_name]));

    let sent = 0;
    const failed: string[] = [];
    for (const r of recipients) {
      const html = personalize(htmlTemplate, nameById[r.id]);
      const ok = await sendOne(r.email, subject, html);
      if (ok) sent++; else failed.push(r.email);
    }

    return json({ data: { sent, failed: failed.length, failed_emails: failed.slice(0, 20) } });
  } catch (err) {
    console.error('send-announcement error:', err);
    await notifyAdminError('send-announcement', err);
    return json({ error: 'server_error', message: `Errore imprevisto: ${err instanceof Error ? err.message : String(err)}` }, 500);
  }
});
