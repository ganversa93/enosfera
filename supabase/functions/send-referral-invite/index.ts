// ════════════════════════════════════════════════════════════════
// ENOSCRIGNO — Edge Function: send-referral-invite
//
// Invia (via Resend) l'invito di un utente a un amico, con il suo
// link di invito personale (programma di invito — vedi
// supabase_schema.sql, migrazione "Programma di invito" e la Edge
// Function scan-label per come viene premiato l'invitante).
//
// Richiede una sessione autenticata. Due controlli prima di spedire:
//   - l'indirizzo non è già un account registrato (altrimenti
//     l'email "ti invito a provare..." non avrebbe senso ed è solo
//     rumore per chi è già utente);
//   - l'utente non ha già mandato troppi inviti nelle ultime 24 ore
//     (referral_invite_sends, stesso principio del rate-limit già
//     usato per send-confirmation-email — qui serve soprattutto a
//     evitare che questo endpoint diventi un relay email abusabile
//     verso indirizzi arbitrari, non a limitare la crescita vera).
// ════════════════════════════════════════════════════════════════

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

const RESEND_API_KEY = Deno.env.get('RESEND_API_KEY')!;
const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!;
const SERVICE_ROLE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;

const FROM_ADDRESS = 'Enoscrigno <noreply@enoscrigno.it>';
const ADMIN_NOTIFICATION_EMAIL = 'enoscrigno@gmail.com';
const SITE_URL = 'https://www.enoscrigno.it';
const MAX_INVITES_PER_DAY = 10;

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

function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function inviteEmailHtml(inviterName: string, link: string): string {
  return `
  <div style="font-family: Inter, Arial, sans-serif; background:#F8F5F1; padding:32px;">
    <div style="max-width:420px; margin:0 auto; background:#6B1839; border-radius:16px; padding:36px; text-align:center;">
      <h1 style="font-family: Georgia, serif; color:#F8F5F1; font-size:24px; margin:0 0 12px;">${escapeHtml(inviterName)} ti invita su Enoscrigno 🍷</h1>
      <p style="color:#E6D2B4; font-size:14px; line-height:1.6; margin:0 0 26px;">
        Enoscrigno è il diario di degustazione e la cantina digitale per appassionati e sommelier — schede AIS/FISAR/ONAV/FIS,
        scansione etichette con l'AI, mappa della tua cantina. Gratis per iniziare.
      </p>
      <a href="${link}" style="display:inline-block; background:#B8892A; color:#2A1B0A; font-weight:600; font-size:15px; padding:13px 32px; border-radius:30px; text-decoration:none;">
        Scopri Enoscrigno
      </a>
      <p style="color:rgba(230,210,180,0.6); font-size:12px; margin-top:28px;">
        Se non ti aspettavi questo invito, ignora pure questa email.
      </p>
    </div>
  </div>`;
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
    const userId = userData.user.id;

    const { data: profile } = await sbAdmin
      .from('profiles').select('full_name, referral_code').eq('id', userId).maybeSingle();
    if (!profile?.referral_code) return json({ error: 'not_found', message: 'Profilo non trovato' }, 403);

    const body = await req.json().catch(() => ({}));
    const friendEmail = (body?.friend_email || '').toString().trim().toLowerCase();
    if (!friendEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(friendEmail)) {
      return json({ error: 'bad_request', message: 'Indirizzo email non valido' }, 400);
    }

    // Già un account registrato? Non ha senso invitarlo a provare l'app.
    const { data: existingId } = await sbAdmin.rpc('get_user_id_by_email', { lookup_email: friendEmail });
    if (existingId) {
      return json({ error: 'already_registered', message: 'Questo indirizzo è già registrato su Enoscrigno.' }, 409);
    }

    // Rate limit: non più di MAX_INVITES_PER_DAY nelle ultime 24 ore.
    const since = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
    const { count } = await sbAdmin
      .from('referral_invite_sends').select('*', { count: 'exact', head: true })
      .eq('user_id', userId).gte('sent_at', since);
    if ((count || 0) >= MAX_INVITES_PER_DAY) {
      return json({ error: 'rate_limited', message: `Hai già inviato ${MAX_INVITES_PER_DAY} inviti nelle ultime 24 ore. Riprova domani.` }, 429);
    }

    const link = `${SITE_URL}/?ref=${profile.referral_code}`;
    const resendResp = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${RESEND_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        from: FROM_ADDRESS,
        to: [friendEmail],
        subject: `${profile.full_name || 'Un amico'} ti invita su Enoscrigno 🍷`,
        html: inviteEmailHtml(profile.full_name || 'Un amico', link),
      }),
    });
    if (!resendResp.ok) {
      const errText = await resendResp.text();
      console.error('Resend error:', errText);
      return json({ error: 'send_failed', message: 'Invio email non riuscito' }, 502);
    }

    await sbAdmin.from('referral_invite_sends').insert({ user_id: userId, friend_email: friendEmail });

    return json({ data: { ok: true } });
  } catch (err) {
    console.error('send-referral-invite error:', err);
    await notifyAdminError('send-referral-invite', err);
    return json({ error: 'server_error', message: 'Errore imprevisto' }, 500);
  }
});
