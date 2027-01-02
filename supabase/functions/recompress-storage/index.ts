// ════════════════════════════════════════════════════════════════
// ENOSCRIGNO — Edge Function: recompress-storage
//
// Manutenzione una tantum: il bucket Storage 'wine-labels' ha ~80 file
// caricati prima che esistesse la compressione lato client
// (compressImage() in index.html, introdotta il 26/10/2026) — sono
// rimasti alla risoluzione/peso della fotocamera originale (fino a
// 5-6 MB l'uno) e pesano da soli quasi la metà dei 444 MB totali del
// bucket, a ridosso del tetto gratuito Supabase. Ogni file caricato
// DOPO quella data è già correttamente compresso (verificato via query
// su storage.objects: zero file oversize dopo il 26/10) — questa
// funzione non cambia nulla per i nuovi upload, serve solo a
// recuperare lo spazio già occupato dai vecchi.
//
// Per ciascun file sopra SIZE_THRESHOLD lo scarica, lo ricomprime con
// GLI STESSI parametri già usati dal client (1600px lato lungo, JPEG
// qualità 82) e lo ricarica sullo STESSO path (upsert) — il link nel
// database non cambia, quindi non serve toccare la tabella wines.
//
// Sicurezza: non cancella mai nulla. Se un file fallisce in un punto
// qualsiasi (download, decodifica, upload) viene saltato e loggato
// nel risultato, lasciando l'originale intatto. Con apply:false
// (default) fa tutto tranne l'upload finale, per vedere l'effetto
// prima di scrivere davvero.
//
// ImageScript (non Sharp: Sharp è un addon nativo, non gira nel
// runtime Deno delle Edge Function) non applica da solo l'orientamento
// EXIF — lo leggiamo e correggiamo a mano prima di ricomprimere,
// altrimenti una foto già corretta (il browser applica l'EXIF quando
// la mostra) verrebbe ricompressa ruotata storta.
//
// Chiamata in batch: ogni invocazione processa al più BATCH_SIZE file
// e restituisce i path già gestiti (handled_paths) — il chiamante li
// passa indietro in "exclude" alla chiamata successiva, finché
// "done: true". Così ogni file viene toccato una sola volta anche se
// resta sopra soglia (caso "nessun guadagno"), senza bisogno di una
// tabella di stato dedicata solo per questa pulizia una tantum.
//
// Solo admin (stesso controllo is_admin delle altre funzioni admin-
// only) — va chiamata dalla console del browser, loggati come admin:
//
//   let exclude = [], done = false;
//   while (!done) {
//     const { data, error } = await sb.functions.invoke('recompress-storage', { body: { apply: true, exclude } });
//     if (error) { console.error(error); break; }
//     console.log(data);
//     exclude = data.handled_paths;
//     done = data.done;
//   }
// ════════════════════════════════════════════════════════════════

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';
import { Image } from 'https://deno.land/x/imagescript@1.3.0/mod.ts';

const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!;
const SERVICE_ROLE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;

const BUCKET = 'wine-labels';
const SIZE_THRESHOLD = 1024 * 1024; // 1 MB — sopra questa soglia un file è quasi certo pre-compressione
const MAX_DIM = 1600;
const QUALITY = 82;
const BATCH_SIZE = 1; // file per invocazione — abbassato da 8 dopo un WORKER_RESOURCE_LIMIT reale in produzione: decodificare più foto pesanti in sequenza nella stessa invocazione esauriva la memoria del worker

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
};

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
}

// Legge il tag EXIF Orientation di un JPEG (1 = nessuna rotazione, o
// assente/non-JPEG/non-EXIF). Qualunque formato inatteso: 1, meglio non
// rischiare una rotazione sbagliata che lasciarne una corretta non
// applicata.
function readJpegOrientation(bytes: Uint8Array): number {
  try {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (view.getUint16(0) !== 0xFFD8) return 1;
    let offset = 2;
    while (offset + 4 <= view.byteLength) {
      const marker = view.getUint16(offset);
      const size = view.getUint16(offset + 2);
      if (marker === 0xFFE1) {
        let p = offset + 4;
        if (view.getUint32(p) !== 0x45786966) return 1; // "Exif"
        p += 6; // "Exif\0\0"
        const tiffStart = p;
        const little = view.getUint16(tiffStart) === 0x4949;
        const ifdOffsetRel = little ? view.getUint32(tiffStart + 4, true) : view.getUint32(tiffStart + 4, false);
        const ifd0 = tiffStart + ifdOffsetRel;
        const numEntries = little ? view.getUint16(ifd0, true) : view.getUint16(ifd0, false);
        for (let i = 0; i < numEntries; i++) {
          const entryOffset = ifd0 + 2 + i * 12;
          const tag = little ? view.getUint16(entryOffset, true) : view.getUint16(entryOffset, false);
          if (tag === 0x0112) {
            return little ? view.getUint16(entryOffset + 8, true) : view.getUint16(entryOffset + 8, false);
          }
        }
        return 1;
      }
      if ((marker & 0xFF00) !== 0xFF00) break;
      offset += 2 + size;
    }
  } catch { /* formato inatteso */ }
  return 1;
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders });

  try {
    const authHeader = req.headers.get('Authorization') || '';
    const token = authHeader.replace('Bearer ', '');
    if (!token) return json({ error: 'auth', message: 'Devi essere autenticato' }, 401);

    const sbAdmin = createClient(SUPABASE_URL, SERVICE_ROLE_KEY);
    const { data: userData, error: userErr } = await sbAdmin.auth.getUser(token);
    if (userErr || !userData?.user) return json({ error: 'auth', message: 'Sessione non valida' }, 401);

    const { data: adminProfile } = await sbAdmin.from('profiles').select('is_admin').eq('id', userData.user.id).maybeSingle();
    if (!adminProfile?.is_admin) return json({ error: 'forbidden', message: 'Solo un admin può usare questa funzione' }, 403);

    const body = await req.json().catch(() => ({}));
    const apply = body?.apply === true;
    const exclude: string[] = Array.isArray(body?.exclude) ? body.exclude.filter((x: unknown) => typeof x === 'string') : [];

    // Enumerazione via Storage API (list), non via PostgREST su
    // storage.objects: funziona sempre con la service role key, a
    // prescindere da quali schema siano esposti nelle impostazioni API
    // del progetto. I path in questo bucket sono sempre un livello solo
    // (userId/..., wineries/..., blog/...): basta un giro di cartelle.
    const objects: Array<{ name: string; size: number }> = [];
    const { data: top, error: topErr } = await sbAdmin.storage.from(BUCKET).list('', { limit: 1000 });
    if (topErr) return json({ error: 'list_failed', message: topErr.message }, 500);
    for (const entry of top || []) {
      if (entry.id === null) {
        const { data: inner, error: innerErr } = await sbAdmin.storage.from(BUCKET).list(entry.name, { limit: 1000 });
        if (innerErr) return json({ error: 'list_failed', message: innerErr.message }, 500);
        for (const f of inner || []) {
          if (f.id !== null) objects.push({ name: `${entry.name}/${f.name}`, size: Number(f.metadata?.size || 0) });
        }
      } else {
        objects.push({ name: entry.name, size: Number(entry.metadata?.size || 0) });
      }
    }

    const excludeSet = new Set(exclude);
    const large = objects.filter(o => !excludeSet.has(o.name) && o.size > SIZE_THRESHOLD);

    const batch = large.slice(0, BATCH_SIZE);
    const results: Array<{ path: string; old_size: number; new_size: number; status: string; error?: string }> = [];

    for (const obj of batch) {
      const oldSize = obj.size;
      try {
        const { data: blob, error: dlErr } = await sbAdmin.storage.from(BUCKET).download(obj.name);
        if (dlErr) throw dlErr;
        const bytes = new Uint8Array(await blob.arrayBuffer());

        const orientation = readJpegOrientation(bytes);
        const image = await Image.decode(bytes);
        // rotate() modifica l'immagine sul posto e restituisce se stessa:
        // non riassegnare (il tipo dichiarato è Image | Frame, condiviso
        // con i fotogrammi GIF, ma per un JPEG è sempre un Image).
        // ATTENZIONE: rotate(deg) di ImageScript gira in senso opposto
        // alla convenzione EXIF "gradi orari" — verificato empiricamente
        // contro l'auto-orientamento di sharp su immagini di test con tag
        // 3/6/8: l'orientamento 6 (che richiederebbe 90° orari) corrisponde
        // qui a rotate(270), e l'8 a rotate(90). Non invertire senza
        // riverificare allo stesso modo.
        if (orientation === 3) image.rotate(180);
        else if (orientation === 6) image.rotate(270);
        else if (orientation === 8) image.rotate(90);
        // 2,4,5,7 implicano anche un flip (rarissimi per foto da fotocamera,
        // sono per scanner): li lasciamo non corretti piuttosto che
        // rischiare un flip sbagliato.

        if (image.width > MAX_DIM || image.height > MAX_DIM) {
          if (image.width > image.height) image.resize(MAX_DIM, Image.RESIZE_AUTO);
          else image.resize(Image.RESIZE_AUTO, MAX_DIM);
        }
        const compressed = await image.encodeJPEG(QUALITY);

        if (compressed.length >= oldSize) {
          results.push({ path: obj.name, old_size: oldSize, new_size: oldSize, status: 'skipped_no_gain' });
          continue;
        }

        if (apply) {
          const { error: upErr } = await sbAdmin.storage.from(BUCKET).upload(obj.name, compressed, {
            upsert: true, contentType: 'image/jpeg', cacheControl: '31536000',
          });
          if (upErr) throw upErr;
        }
        results.push({ path: obj.name, old_size: oldSize, new_size: compressed.length, status: apply ? 'recompressed' : 'would_recompress' });
      } catch (e) {
        results.push({ path: obj.name, old_size: oldSize, new_size: oldSize, status: 'error', error: String(e instanceof Error ? e.message : e) });
      }
    }

    const handledPaths = [...exclude, ...batch.map(o => o.name)];
    const remaining = large.length - batch.length;

    return json({
      mode: apply ? 'apply' : 'dry-run',
      processed_this_batch: batch.length,
      results,
      totals: {
        old: results.reduce((s, r) => s + r.old_size, 0),
        new: results.reduce((s, r) => s + r.new_size, 0),
      },
      handled_paths: handledPaths,
      remaining,
      done: remaining <= 0,
    });
  } catch (e) {
    console.error('recompress-storage error:', e);
    return json({ error: 'internal', message: String(e instanceof Error ? e.message : e) }, 500);
  }
});
