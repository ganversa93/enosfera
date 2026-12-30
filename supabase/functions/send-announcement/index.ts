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
// only). Tre modalità:
//   - test_only: true   → invia una sola copia all'indirizzo
//     dell'admin stesso, per vedere il risultato prima di spedire a
//     tutti. Non tocca la coda né il budget giornaliero.
//   - drain_only: true  → non accoda nulla di nuovo, riprende solo a
//     inviare quanto è già in coda da una chiamata precedente (utile
//     il giorno dopo, quando il budget giornaliero si è liberato).
//   - altrimenti (subject + html) → recupera tutte le email da
//     auth.users (Admin API, service role — profiles non ha una
//     colonna email), accoda chi non è già in coda per lo stesso
//     oggetto, poi invia subito quanti ne rientrano nel budget.
//
// Perché una coda: Resend sul piano gratuito ha un tetto di 100
// email/giorno, condiviso con le email transazionali (conferma
// registrazione, notifica admin, inviti referral) — un invio a tutti
// gli utenti può da solo esaurirlo. BULK_DAILY_BUDGET tiene gli invii
// di massa sotto quel tetto, lasciando margine al traffico
// transazionale di tutti i giorni; quello che non rientra oggi resta
// in coda (tabella email_queue) e riparte alla chiamata successiva.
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
// Il tetto reale di Resend sul piano gratuito è 100/giorno. Ne
// riserviamo una parte agli invii di massa, il resto resta margine
// per le email transazionali che partono comunque ogni giorno.
const BULK_DAILY_BUDGET = 80;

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

// Quante email risultano già inviate (da questa coda) dalla mezzanotte
// UTC di oggi — stesso riferimento "now()" usato altrove nello schema
// (es. referral), nessun fuso orario dedicato.
async function sentToday(sbAdmin: ReturnType<typeof createClient>): Promise<number> {
  const startOfDay = new Date(); startOfDay.setUTCHours(0, 0, 0, 0);
  const { count } = await sbAdmin
    .from('email_queue')
    .select('id', { count: 'exact', head: true })
    .eq('status', 'sent')
    .gte('sent_at', startOfDay.toISOString());
  return count || 0;
}

// Invia quante email pendenti in coda rientrano nel budget rimasto
// oggi, più vecchie prima. Ritorna quante ne ha effettivamente inviate
// (e quante fallite) in questa chiamata.
async function drainQueue(sbAdmin: ReturnType<typeof createClient>) {
  const already = await sentToday(sbAdmin);
  const budgetLeft = Math.max(0, BULK_DAILY_BUDGET - already);
  if (!budgetLeft) return { sentNow: 0, failedNow: 0 };

  const { data: pending } = await sbAdmin
    .from('email_queue')
    .select('id, to_email, subject, html, attempts')
    .eq('status', 'pending')
    .order('created_at', { ascending: true })
    .limit(budgetLeft);

  let sentNow = 0, failedNow = 0;
  for (const row of pending || []) {
    const ok = await sendOne(row.to_email, row.subject, row.html);
    if (ok) {
      sentNow++;
      await sbAdmin.from('email_queue').update({ status: 'sent', sent_at: new Date().toISOString() }).eq('id', row.id);
    } else {
      failedNow++;
      // Dopo 3 tentativi falliti non viene più ritentata automaticamente
      // (resta "failed", visibile solo lato database) — evita di
      // consumare budget indefinitamente su un indirizzo che respinge
      // sempre l'invio.
      const attempts = (row.attempts || 0) + 1;
      await sbAdmin.from('email_queue').update({
        attempts, last_error: 'Resend ha rifiutato l\'invio',
        status: attempts >= 3 ? 'failed' : 'pending',
      }).eq('id', row.id);
    }
  }
  return { sentNow, failedNow };
}

async function queueStatus(sbAdmin: ReturnType<typeof createClient>) {
  const { count: remaining } = await sbAdmin.from('email_queue').select('id', { count: 'exact', head: true }).eq('status', 'pending');
  return { remaining_in_queue: remaining || 0 };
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
    const testOnly = body?.test_only === true;
    const drainOnly = body?.drain_only === true;

    if (testOnly) {
      const subject = (body?.subject || '').toString().trim().slice(0, MAX_SUBJECT_LEN);
      const htmlTemplate = (body?.html || '').toString().trim().slice(0, MAX_HTML_LEN);
      if (!subject || !htmlTemplate) return json({ error: 'bad_request', message: 'Oggetto e corpo email sono obbligatori' }, 400);
      const ok = await sendOne(userData.user.email!, `[PROVA] ${subject}`, personalize(htmlTemplate, adminProfile?.full_name));
      if (!ok) return json({ error: 'send_failed', message: 'Invio di prova non riuscito' }, 502);
      return json({ data: { sent: 1, failed: 0, test: true } });
    }

    if (drainOnly) {
      const { sentNow, failedNow } = await drainQueue(sbAdmin);
      const { remaining_in_queue } = await queueStatus(sbAdmin);
      return json({ data: { queued: 0, sent: sentNow, failed: failedNow, remaining_in_queue } });
    }

    const subject = (body?.subject || '').toString().trim().slice(0, MAX_SUBJECT_LEN);
    const htmlTemplate = (body?.html || '').toString().trim().slice(0, MAX_HTML_LEN);
    if (!subject || !htmlTemplate) return json({ error: 'bad_request', message: 'Oggetto e corpo email sono obbligatori' }, 400);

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

    // Non riaccodare chi è già in coda (pending o già inviato) per
    // questo stesso oggetto — capita se l'admin preme due volte "Invia
    // a tutti" sulla stessa campagna, o la riprende il giorno dopo.
    const { data: already } = await sbAdmin
      .from('email_queue')
      .select('to_email')
      .eq('subject', subject)
      .in('status', ['pending', 'sent']);
    const alreadyQueued = new Set((already || []).map(r => r.to_email));

    const rowsToInsert = recipients
      .filter(r => !alreadyQueued.has(r.email))
      .map(r => ({ to_email: r.email, subject, html: personalize(htmlTemplate, nameById[r.id]) }));

    if (rowsToInsert.length) {
      const { error: insertErr } = await sbAdmin.from('email_queue').insert(rowsToInsert);
      if (insertErr) return json({ error: 'queue_insert_failed', message: insertErr.message }, 500);
    }

    const { sentNow, failedNow } = await drainQueue(sbAdmin);
    const { remaining_in_queue } = await queueStatus(sbAdmin);

    return json({ data: { queued: rowsToInsert.length, sent: sentNow, failed: failedNow, remaining_in_queue } });
  } catch (err) {
    console.error('send-announcement error:', err);
    await notifyAdminError('send-announcement', err);
    return json({ error: 'server_error', message: `Errore imprevisto: ${err instanceof Error ? err.message : String(err)}` }, 500);
  }
});
