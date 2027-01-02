#!/usr/bin/env node
// Una tantum: ricomprime i file del bucket Storage 'wine-labels' caricati
// prima che esistesse la compressione lato client (compressImage() in
// index.html, introdotta il 26/10/2026) — quei file sono rimasti alla
// risoluzione/peso originali (fino a 5-6 MB l'uno). Li riporta agli stessi
// parametri usati oggi dal client (1600px lato lungo, JPEG qualità 0.82).
//
// Sicurezza: non cancella mai nulla. Ogni file viene sostituito sullo
// stesso path solo con upload(..., { upsert: true }) — se il download, la
// ricompressione o l'upload falliscono per un file, quel file viene
// semplicemente saltato (loggato come errore) e l'originale resta
// intatto; si passa al successivo. Di default gira in modalità --dry-run
// (scarica e ricomprime ma non carica nulla): va rilanciato con --apply
// per scrivere davvero su Storage.
//
// Uso:
//   SUPABASE_URL=... SUPABASE_SERVICE_ROLE_KEY=... node scripts/recompress-large-storage-objects.mjs
//   SUPABASE_URL=... SUPABASE_SERVICE_ROLE_KEY=... node scripts/recompress-large-storage-objects.mjs --apply
//
// La service role key si trova in Supabase Dashboard → Project Settings →
// API → service_role (segreta, bypassa le RLS: non va mai messa nel
// frontend né committata — solo esportata nell'ambiente di chi lancia
// questo script).

import { createClient } from '@supabase/supabase-js';
import sharp from 'sharp';

const BUCKET = 'wine-labels';
const THRESHOLD_BYTES = 1024 * 1024; // 1 MB — sopra questa soglia un file è quasi certo pre-compressione
const MAX_DIM = 1600;
const QUALITY = 82; // sharp vuole 0-100, compressImage() lato client usa 0.82

const APPLY = process.argv.includes('--apply');

const SUPABASE_URL = process.env.SUPABASE_URL;
const SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
if (!SUPABASE_URL || !SERVICE_ROLE_KEY) {
  console.error('Mancano SUPABASE_URL e/o SUPABASE_SERVICE_ROLE_KEY nell\'ambiente.');
  process.exit(1);
}

const supabase = createClient(SUPABASE_URL, SERVICE_ROLE_KEY);

function fmtKB(bytes) { return (bytes / 1024).toFixed(0) + ' KB'; }

async function main() {
  console.log(APPLY ? 'Modalità: APPLY (scrive davvero su Storage)' : 'Modalità: DRY-RUN (nessuna scrittura — aggiungi --apply per farlo sul serio)');

  // storage.objects è schema 'storage': esposto via PostgREST con .schema().
  const { data: objects, error: listErr } = await supabase
    .schema('storage')
    .from('objects')
    .select('name, metadata, created_at')
    .eq('bucket_id', BUCKET);
  if (listErr) { console.error('Impossibile leggere storage.objects:', listErr.message); process.exit(1); }

  const large = (objects || []).filter(o => Number(o.metadata?.size || 0) > THRESHOLD_BYTES);
  console.log(`Trovati ${large.length} file sopra ${fmtKB(THRESHOLD_BYTES)} su ${objects.length} totali nel bucket '${BUCKET}'.\n`);

  let totalOld = 0, totalNew = 0, ok = 0, skipped = 0, failed = 0;

  for (const obj of large) {
    const oldSize = Number(obj.metadata.size);
    totalOld += oldSize;
    try {
      const { data: blob, error: dlErr } = await supabase.storage.from(BUCKET).download(obj.name);
      if (dlErr) throw dlErr;
      const buf = Buffer.from(await blob.arrayBuffer());

      const compressed = await sharp(buf)
        .rotate() // applica l'orientamento EXIF prima di rimuoverlo (come farebbe il canvas del browser)
        .resize({ width: MAX_DIM, height: MAX_DIM, fit: 'inside', withoutEnlargement: true })
        .jpeg({ quality: QUALITY })
        .toBuffer();

      if (compressed.length >= oldSize) {
        console.log(`= ${obj.name}: ricompresso non più piccolo (${fmtKB(oldSize)} → ${fmtKB(compressed.length)}), saltato`);
        totalNew += oldSize;
        skipped++;
        continue;
      }

      if (APPLY) {
        const { error: upErr } = await supabase.storage.from(BUCKET).upload(obj.name, compressed, {
          upsert: true, contentType: 'image/jpeg', cacheControl: '31536000',
        });
        if (upErr) throw upErr;
      }

      console.log(`✓ ${obj.name}: ${fmtKB(oldSize)} → ${fmtKB(compressed.length)}`);
      totalNew += compressed.length;
      ok++;
    } catch (e) {
      console.error(`✗ ${obj.name}: ${e.message || e} — originale lasciato intatto`);
      totalNew += oldSize;
      failed++;
    }
  }

  console.log(`\nRiepilogo: ${ok} ricompressi, ${skipped} saltati (nessun guadagno), ${failed} errori.`);
  console.log(`Peso: ${fmtKB(totalOld)} → ${fmtKB(totalNew)} (risparmio stimato ${fmtKB(totalOld - totalNew)})`);
  if (!APPLY) console.log('\nQuesto era un dry-run: nessun file è stato scritto. Rilancia con --apply per applicare davvero.');
}

main();
