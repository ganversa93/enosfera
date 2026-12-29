import { test, expect } from '@playwright/test';

// Nessun login reale (niente account Supabase di test disponibile in CI):
// questi test coprono solo quello che si può verificare senza backend —
// caricamento dell'app e integrità dei gestori inline onclick/onchange.
// Test autenticati (flussi reali con un account Supabase di prova) sono
// un'estensione futura, non coperta qui.

// index.html?login=1 è il link "Accedi" reale della landing page: senza un
// intento esplicito nell'URL (query/hash) e senza sessione, l'app
// reindirizza a landing.html per scopi SEO (vedi index.html) — qui serve
// per arrivare dritti sullo schermo di login, come farebbe un utente vero.
test('la app si carica e mostra la schermata di login', async ({ page }) => {
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.goto('/index.html?login=1');
  await expect(page.locator('#screen-login')).toBeVisible();
  expect(errors).toEqual([]);
});

// Regressione per il bug trovato scrivendo questo stesso test: 3 funzioni
// (calcONAV, updateRegProvinceOptions, updateProfileProvinceOptions) erano
// referenziate da attributi onchange/oninput ma mai esposte su window (le
// funzioni dentro <script type="module"> non diventano globali da sole),
// quindi ogni interazione con quei campi lanciava un ReferenceError in
// console invece di aggiornare la UI. Questo test fallisce di nuovo se
// capita su una qualunque altra funzione richiamata da un attributo inline.
test('ogni funzione richiamata da un attributo onclick/onchange/oninput inline è raggiungibile su window', async ({ page }) => {
  await page.goto('/index.html?login=1');
  const html = await page.content();
  const RESERVED = new Set(['if', 'else', 'return', 'true', 'false', 'null', 'this', 'new', 'typeof', 'void', 'delete']);
  const names = new Set();
  for (const m of html.matchAll(/\son\w+="\s*([a-zA-Z_$][a-zA-Z0-9_$]*)\(/g)) {
    if (!RESERVED.has(m[1])) names.add(m[1]);
  }
  expect(names.size).toBeGreaterThan(50); // sanity check: l'estrazione ha trovato qualcosa di sensato

  const missing = await page.evaluate((list) => list.filter(n => typeof window[n] !== 'function'), [...names]);
  expect(missing).toEqual([]);
});

test('il service worker si registra senza errori', async ({ page }) => {
  await page.goto('/index.html?login=1');
  const swState = await page.evaluate(async () => {
    if (!('serviceWorker' in navigator)) return 'unsupported';
    const reg = await navigator.serviceWorker.ready.catch(e => e.message);
    return typeof reg === 'string' ? reg : 'registered';
  });
  expect(swState).toBe('registered');
});
