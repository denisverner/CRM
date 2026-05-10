// ============================================================
// OK Žaluzie – Automatizace SMS evidence
// Google Apps Script + Gemini 2.5 Flash Lite + People API
// ============================================================

const CONFIG = {
  GMAIL_LABEL:      'sms-zakaznici',
  GMAIL_LABEL_CHYBA: 'sms-chyba',        // Štítek pro zprávy co selhaly
// SHEET_ID:         'xxx',
  SHEET_NAME:       'Zákazníci',
  PLAN_SHEET:       'Plán tras',
  LOG_SHEET:        'Chyby & Logy',      // Záložní log list
  ID_PREFIX:        'ZAP',               // Fallback pokud PSČ neznámé
  KRAJE: {
    '1': 'PR',  // Praha
    '2': 'SC',  // Středočeský
    '3': 'JC',  // Jihočeský + Plzeňský
    '4': 'KA',  // Karlovarský + Ústecký
    '5': 'LI',  // Liberecký + Královéhradecký
    '6': 'JM',  // Jihomoravský
    '7': 'MS',  // Severomoravský
    '8': 'MS',  //
    '9': 'VY',  //
  }
};

const STAVY = ['Nový', 'Domluveno', 'Objednáno', 'Hotovo', 'Zrušeno'];

// ============================================================
// 1. HLAVNÍ PROCESOR (Trigger 1x za 24h)
// ============================================================
function zpracujNoveSMS() {
  const apiKey = PropertiesService.getScriptProperties().getProperty('GEMINI_API_KEY');
  if (!apiKey) {
    Logger.log('❌ Chybí API klíč. Spusť nastavitKlic().');
    return;
  }

  const label = GmailApp.getUserLabelByName(CONFIG.GMAIL_LABEL);
  if (!label) {
    Logger.log('❌ Štítek "' + CONFIG.GMAIL_LABEL + '" neexistuje.');
    return;
  }

  // Zajisti štítek pro chybové zprávy
  let chybaLabel = GmailApp.getUserLabelByName(CONFIG.GMAIL_LABEL_CHYBA);
  if (!chybaLabel) {
    chybaLabel = GmailApp.createLabel(CONFIG.GMAIL_LABEL_CHYBA);
  }

  const threads = label.getThreads(0, 20);
  let zpracovano = 0;
  let chyb = 0;

  for (const thread of threads) {
    for (const msg of thread.getMessages()) {
      if (!msg.isUnread()) continue;

      const smsText = msg.getPlainBody();
      const predmet = msg.getSubject();
      Logger.log('📱 Zpracovávám: ' + smsText.substring(0, 60) + '...');

      // --- KROK 1: AI parsování ---
      let data = null;
      try {
        data = parsujSMSPomociGemini(smsText, apiKey);
      } catch (e) {
        Logger.log('❌ AI výjimka: ' + e.toString());
      }

      if (!data) {
        // Neoznačuj jako přečtené! Přidej štítek chyby pro ruční kontrolu.
        Logger.log('⚠️ AI selhala – zpráva zůstává nepřečtená pro ruční kontrolu');
        thread.addLabel(chybaLabel);
        zapisChybuDoLogu('AI selhala', predmet, smsText, '');
        chyb++;
        Utilities.sleep(3000);
        continue;
      }

      // --- KROK 2: Metadata ---
      data.id          = generujID(data.psc);
      data.datum       = new Date().toLocaleDateString('cs-CZ');
      data.stav        = 'Nový';
      data.adresa_maps = sestavAdresuMaps(data);

      // --- KROK 3: Zápis do tabulky (primární – MUSÍ projít) ---
      try {
        zapisDoTabulky(data);
        Logger.log('✅ Tabulka: ' + data.id);
      } catch (e) {
        // Tabulka selhala = data by se ztratila, NENAČTI zprávu
        Logger.log('❌ KRITICKÁ CHYBA zápisu do tabulky: ' + e.toString());
        thread.addLabel(chybaLabel);
        zapisChybuDoLogu('Zápis do tabulky selhal', predmet, smsText, e.toString());
        chyb++;
        Utilities.sleep(3000);
        continue;
      }

      // --- KROK 4: Google Kontakt (sekundární – může selhat bez ztráty dat) ---
      try {
        const contactResourceName = vytvorKontakt(data);
        aktualizujContactId(data.id, contactResourceName);
        Logger.log('✅ Kontakt: ' + contactResourceName);
      } catch (e) {
        // Kontakt selhal – nevadí, data jsou v tabulce
        Logger.log('⚠️ Kontakt se nepodařilo vytvořit (data jsou v tabulce): ' + e.toString());
        zapisChybuDoLogu('Kontakt selhal – data zachována', predmet, smsText, e.toString());
      }

      // --- KROK 5: Označit jako přečtené POUZE po úspěšném zápisu do tabulky ---
      msg.markRead();
      zpracovano++;
      Logger.log('🏁 ' + data.id + ' – ' + (data.jmeno || '') + ' ' + (data.prijmeni || ''));

      Utilities.sleep(3000);
    }
  }

  Logger.log('=== Hotovo: ' + zpracovano + ' zpracováno, ' + chyb + ' chyb ===');
}

// ============================================================
// 2. AI LOGIKA
// ============================================================
function parsujSMSPomociGemini(text, apiKey) {
  const prompt = `Extrahuj z SMS do JSON. Vrať JEN JSON bez komentářů:
{"jmeno":null,"prijmeni":null,"telefon":null,"ulice":null,"mesto":null,"psc":null,"typ_pozadavku":null,"dostupnost":null,"nedostupnost":null,"poznamka":null}
telefon: mezinárodní formát (+420...) nebo null. typ_pozadavku: žaluzie|sítě|servis|jiné|null
SMS: "${text}"`;

  const url = `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash-lite:generateContent?key=${apiKey}`;

  const res = UrlFetchApp.fetch(url, {
    method: 'POST',
    contentType: 'application/json',
    payload: JSON.stringify({
      contents: [{ parts: [{ text: prompt }] }],
      generationConfig: { temperature: 0.1, maxOutputTokens: 512 }
    }),
    muteHttpExceptions: true
  });

  if (res.getResponseCode() !== 200) {
    Logger.log('❌ API chyba ' + res.getResponseCode() + ': ' + res.getContentText().substring(0, 300));
    return null;
  }

  const json = JSON.parse(res.getContentText());
  let aiText = json?.candidates?.[0]?.content?.parts?.[0]?.text;
  if (!aiText) return null;

  aiText = aiText.replace(/```json/gi, '').replace(/```/g, '').trim();

  try {
    return JSON.parse(aiText);
  } catch (e) {
    Logger.log('❌ JSON parse chyba: ' + aiText.substring(0, 200));
    return null;
  }
}

// ============================================================
// 3. HELPERS
// ============================================================
function sestavAdresuMaps(data) {
  const casti = [data.ulice, data.mesto, data.psc].filter(Boolean);
  if (casti.length === 0) return '';
  return 'https://www.google.com/maps/search/?api=1&query=' + encodeURIComponent(casti.join(', ') + ', Česká republika');
}

function generujID(psc) {
  const rok = String(new Date().getFullYear()).substring(2);
  const prvniCislice = String(psc || '').replace(/\s/g, '').charAt(0);
  const kraj = CONFIG.KRAJE[prvniCislice] || CONFIG.ID_PREFIX;
  const prefix = kraj + '-' + rok + '-';

  const ss = SpreadsheetApp.openById(CONFIG.SHEET_ID);
  const sheet = ss.getSheetByName(CONFIG.SHEET_NAME);

  if (!sheet || sheet.getLastRow() <= 1) {
    return prefix + '0001';
  }

  const values = sheet.getRange('A2:A' + sheet.getLastRow()).getValues();
  let maxNum = 0;

  values.forEach(row => {
    const id = String(row[0]);
    if (id.startsWith(prefix)) {
      const num = parseInt(id.replace(prefix, '')) || 0;
      if (num > maxNum) maxNum = num;
    }
  });

  // Ochrana proti duplicitám – přečti znovu a ověř
  let kandidat = maxNum + 1;
  const vsechnaID = new Set(values.map(r => String(r[0])));
  while (vsechnaID.has(prefix + String(kandidat).padStart(4, '0'))) {
    kandidat++;
  }

  return prefix + String(kandidat).padStart(4, '0');
}

// Zapíše chybu do záložního logu v tabulce
function zapisChybuDoLogu(typ, predmet, smsText, detail) {
  try {
    const ss = SpreadsheetApp.openById(CONFIG.SHEET_ID);
    let log = ss.getSheetByName(CONFIG.LOG_SHEET);
    if (!log) {
      log = ss.insertSheet(CONFIG.LOG_SHEET);
      log.appendRow(['Datum', 'Typ chyby', 'Předmět emailu', 'SMS text', 'Detail chyby']);
      log.getRange(1, 1, 1, 5).setFontWeight('bold').setBackground('#f4cccc');
    }
    log.appendRow([
      new Date().toLocaleString('cs-CZ'),
      typ,
      predmet || '',
      smsText ? smsText.substring(0, 200) : '',
      detail ? detail.substring(0, 500) : ''
    ]);
  } catch (e) {
    Logger.log('⚠️ Log chyby se nepodařilo zapsat: ' + e.message);
  }
}

// ============================================================
// 4. TABULKA
// ============================================================
function zapisDoTabulky(data) {
  const ss = SpreadsheetApp.openById(CONFIG.SHEET_ID);
  let sheet = ss.getSheetByName(CONFIG.SHEET_NAME) || ss.insertSheet(CONFIG.SHEET_NAME);

  if (sheet.getLastRow() === 0) {
    const header = [
      'ID', 'Datum', 'Jméno', 'Příjmení', 'Telefon',
      'Ulice', 'Město', 'PSČ', 'Typ', 'Dostupnost',
      'Nedostupnost', 'Stav', 'Poznámka', 'Google Maps', 'Contact ID'
    ];
    sheet.appendRow(header);
    sheet.getRange(1, 1, 1, header.length)
      .setFontWeight('bold')
      .setBackground('#1a73e8')
      .setFontColor('#ffffff');
    sheet.setFrozenRows(1);
  }

  sheet.appendRow([
    data.id,
    data.datum,
    data.jmeno         || '',
    data.prijmeni      || '',
    data.telefon       || '',
    data.ulice         || '',
    data.mesto         || '',
    data.psc           || '',
    data.typ_pozadavku || '',
    data.dostupnost    || '',
    data.nedostupnost  || '',
    data.stav,
    data.poznamka      || '',
    '',   // Maps – nastavíme jako hyperlink níže
    ''    // Contact ID – doplní se
  ]);

  // Hyperlink na Google Maps
  if (data.adresa_maps) {
    sheet.getRange(sheet.getLastRow(), 14)
      .setFormula('=HYPERLINK("' + data.adresa_maps + '","📍 Mapa")');
  }
}

function aktualizujContactId(zakaznikId, contactId) {
  const sheet = SpreadsheetApp.openById(CONFIG.SHEET_ID).getSheetByName(CONFIG.SHEET_NAME);
  if (!sheet) return;
  const data = sheet.getDataRange().getValues();
  for (let i = 1; i < data.length; i++) {
    if (data[i][0] === zakaznikId) {
      sheet.getRange(i + 1, 15).setValue(contactId);
      break;
    }
  }
}

// ============================================================
// 5. GOOGLE KONTAKTY
// ============================================================
function vytvorKontakt(data) {
  const stavLabel = zajistiStavLabel(data.stav);

  const kontakt = {
    names: [{ givenName: data.jmeno || '', familyName: data.prijmeni || 'Zákazník' }],
    phoneNumbers: data.telefon ? [{ value: data.telefon, type: 'mobile' }] : [],
    addresses: (data.ulice || data.mesto) ? [{
      streetAddress: data.ulice || '',
      city:          data.mesto || '',
      postalCode:    data.psc   || '',
      countryCode:   'CZ'
    }] : [],
    biographies: [{
      value: [
        'ID: ' + data.id,
        'Požadavek: ' + (data.typ_pozadavku || '—'),
        'Stav: ' + data.stav,
        'Dostupnost: ' + (data.dostupnost || '—'),
        data.poznamka ? 'Poznámka: ' + data.poznamka : ''
      ].filter(Boolean).join('\n'),
      contentType: 'TEXT_PLAIN'
    }],
    memberships: stavLabel ? [{ contactGroupMembership: { contactGroupResourceName: stavLabel } }] : []
  };

  const res = People.People.createContact(kontakt);
  return res.resourceName;
}

function zajistiStavLabel(stav) {
  try {
    const skupiny = People.ContactGroups.list();
    const existujici = (skupiny.contactGroups || []).find(g => g.name === stav);
    if (existujici) return existujici.resourceName;
    const nova = People.ContactGroups.create({ contactGroup: { name: stav } });
    return nova.resourceName;
  } catch (e) {
    Logger.log('⚠️ Štítek kontaktu selhal: ' + e.message);
    return null;
  }
}

// ============================================================
// 6. LOGISTIKA
// ============================================================
function seskupZakaznikyPodlePSC() {
  const ss    = SpreadsheetApp.openById(CONFIG.SHEET_ID);
  const zdroj = ss.getSheetByName(CONFIG.SHEET_NAME);
  if (!zdroj) return;

  const radky = zdroj.getDataRange().getValues().slice(1).filter(r => r[0]);
  const skupiny = {};

  radky.forEach(r => {
    const oblast = String(r[7] || '000').replace(/\s/g, '').substring(0, 3);
    if (!skupiny[oblast]) skupiny[oblast] = [];
    skupiny[oblast].push(r);
  });

  let plan = ss.getSheetByName(CONFIG.PLAN_SHEET) || ss.insertSheet(CONFIG.PLAN_SHEET);
  plan.clear();
  let r = 1;

  Object.keys(skupiny).sort().forEach(oblast => {
    plan.getRange(r, 1, 1, 6).merge()
      .setValue('📍 Oblast: ' + oblast + 'xx  (' + skupiny[oblast].length + ' zákazníků)')
      .setBackground('#fbbc04').setFontWeight('bold');
    r++;
    plan.getRange(r, 1, 1, 6)
      .setValues([['ID', 'Jméno', 'Telefon', 'Adresa', 'Typ', 'Stav']])
      .setFontWeight('bold').setBackground('#fff3cd');
    r++;
    skupiny[oblast].forEach(z => {
      plan.getRange(r, 1, 1, 6).setValues([[
        z[0], (z[3] + ' ' + z[2]).trim(), z[4],
        (z[5] + ', ' + z[6]).replace(/^,\s*/, ''), z[8], z[11]
      ]]);
      r++;
    });
    r++;
  });

  plan.autoResizeColumns(1, 6);
  Logger.log('✅ Plán tras aktualizován');
}

// ============================================================
// 7. SETUP & TRIGGERS
// ============================================================
function nastavitKlic() {
  const ui = SpreadsheetApp.getUi();
  const res = ui.prompt('Zabezpečení', 'Vlož Gemini API klíč:', ui.ButtonSet.OK);
  PropertiesService.getScriptProperties().setProperty('GEMINI_API_KEY', res.getResponseText().trim());
  ui.alert('✅ API klíč uložen.');
}

function nastavTrigger() {
  ScriptApp.getProjectTriggers()
    .filter(t => t.getHandlerFunction() === 'zpracujNoveSMS')
    .forEach(t => ScriptApp.deleteTrigger(t));

  ScriptApp.newTrigger('zpracujNoveSMS')
    .timeBased()
    .everyDays(1)
    .atHour(2)
    .create();

  Logger.log('✅ Trigger nastaven – každý den ve 2:00');
}

// ============================================================
// 9. RETRY – Ruční opakování chybových SMS
// ============================================================
function opakujChyboveSMS() {
  const apiKey = PropertiesService.getScriptProperties().getProperty('GEMINI_API_KEY');
  if (!apiKey) { Logger.log('❌ Chybí API klíč.'); return; }

  const chybaLabel = GmailApp.getUserLabelByName(CONFIG.GMAIL_LABEL_CHYBA);
  if (!chybaLabel) {
    Logger.log('⚠️ Štítek "' + CONFIG.GMAIL_LABEL_CHYBA + '" neexistuje – žádné chybové SMS.');
    return;
  }

  const threads = chybaLabel.getThreads(0, 20);
  Logger.log('🔄 Nalezeno ' + threads.length + ' chybových vláken k opakování');

  let uspech = 0;
  let selhani = 0;

  for (const thread of threads) {
    for (const msg of thread.getMessages()) {
      if (!msg.isUnread()) continue;

      const smsText = msg.getPlainBody();
      const predmet = msg.getSubject();
      Logger.log('🔄 Zkouším znovu: ' + smsText.substring(0, 50) + '...');

      // AI parsování
      let data = null;
      try {
        data = parsujSMSPomociGemini(smsText, apiKey);
      } catch (e) {
        Logger.log('❌ AI výjimka: ' + e.toString());
      }

      if (!data) {
        Logger.log('⚠️ Znovu selhalo – zůstává ve štítku chyb');
        selhani++;
        Utilities.sleep(3000);
        continue;
      }

      // Metadata
      data.id          = generujID(data.psc);
      data.datum       = new Date().toLocaleDateString('cs-CZ');
      data.stav        = 'Nový';
      data.adresa_maps = sestavAdresuMaps(data);

      // Zápis do tabulky (primární)
      try {
        zapisDoTabulky(data);
        Logger.log('✅ Tabulka: ' + data.id);
      } catch (e) {
        Logger.log('❌ Zápis selhal: ' + e.toString());
        zapisChybuDoLogu('Retry – zápis selhal', predmet, smsText, e.toString());
        selhani++;
        Utilities.sleep(3000);
        continue;
      }

      // Kontakt (sekundární – může selhat)
      try {
        const contactId = vytvorKontakt(data);
        aktualizujContactId(data.id, contactId);
        Logger.log('✅ Kontakt: ' + contactId);
      } catch (e) {
        Logger.log('⚠️ Kontakt selhal (data zachována): ' + e.message);
        zapisChybuDoLogu('Retry – kontakt selhal, data zachována', predmet, smsText, e.toString());
      }

      // Úspěch – odeber štítek chyby, označ jako přečtené
      thread.removeLabel(chybaLabel);
      msg.markRead();
      uspech++;
      Logger.log('🏁 ' + data.id + ' – opraveno');

      Utilities.sleep(3000);
    }
  }

  Logger.log('=== Retry hotovo: ' + uspech + ' opraveno, ' + selhani + ' stále selhává ===');
}

// ============================================================
// 8. DIAGNOSTIKA
// ============================================================
function diagnostika() {
  const apiKey = PropertiesService.getScriptProperties().getProperty('GEMINI_API_KEY');
  Logger.log('🔑 API klíč: ' + (apiKey ? 'ANO (' + apiKey.substring(0,8) + '...)' : 'NE'));

  const label = GmailApp.getUserLabelByName(CONFIG.GMAIL_LABEL);
  Logger.log('📧 Štítek "' + CONFIG.GMAIL_LABEL + '": ' + (label ? 'NALEZEN' : 'NENALEZEN'));

  if (label) {
    const threads = label.getThreads(0, 20);
    Logger.log('📨 Vláken: ' + threads.length);
    let neprectene = 0;
    threads.forEach(t => t.getMessages().forEach(m => { if (m.isUnread()) neprectene++; }));
    Logger.log('📬 Nepřečtených: ' + neprectene);
  }

  const chybaLabel = GmailApp.getUserLabelByName(CONFIG.GMAIL_LABEL_CHYBA);
  Logger.log('⚠️ Štítek chyb "' + CONFIG.GMAIL_LABEL_CHYBA + '": ' + (chybaLabel ? 'NALEZEN' : 'bude vytvořen automaticky'));

  try {
    const sheet = SpreadsheetApp.openById(CONFIG.SHEET_ID).getSheetByName(CONFIG.SHEET_NAME);
    Logger.log('📊 List "' + CONFIG.SHEET_NAME + '": ' + (sheet ? 'NALEZEN, řádků: ' + sheet.getLastRow() : 'NENALEZEN'));
  } catch(e) {
    Logger.log('📊 Tabulka CHYBA: ' + e.message);
  }
}

function diagnostikaZapisu() {
  const apiKey = PropertiesService.getScriptProperties().getProperty('GEMINI_API_KEY');
  const testSMS = 'Dobrý den, chci žaluzie do obývacího pokoje. Bydlím Ostrava-Poruba, Hlavní 55, PSČ 70800. Dostupný Po-Pá dopoledne. Pavel Novák, tel 777 123 456';

  Logger.log('🧪 Test SMS: ' + testSMS);

  const data = parsujSMSPomociGemini(testSMS, apiKey);
  Logger.log('AI výsledek: ' + JSON.stringify(data));

  if (!data) { Logger.log('❌ AI vrátila null'); return; }

  Logger.log('PSČ: "' + data.psc + '" → Kraj: ' + (CONFIG.KRAJE[String(data.psc||'').charAt(0)] || 'ZAP (fallback)'));

  data.id          = generujID(data.psc);
  data.datum       = new Date().toLocaleDateString('cs-CZ');
  data.stav        = 'Nový';
  data.adresa_maps = sestavAdresuMaps(data);

  Logger.log('ID: ' + data.id);
  Logger.log('Maps URL: ' + data.adresa_maps);

  try {
    zapisDoTabulky(data);
    Logger.log('✅ Zápis do tabulky OK');
  } catch(e) {
    Logger.log('❌ Chyba zápisu: ' + e.toString());
  }
}