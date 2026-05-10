# OK Žaluzie – CRM Automatizace SMS

Automatický systém pro zpracování zákaznických poptávek přijatých přes SMS. Zprávy jsou přeposílány do Gmailu, kde je skript zpracuje pomocí Gemini AI, uloží do Google Sheets a vytvoří záznam v Google Kontaktech.

---

## Jak to funguje

```
SMS od zákazníka
      ↓
SMS Forwarder / Tasker → přepošle do Gmailu se štítkem sms-zakaznici
      ↓
Google Apps Script (trigger 1x denně ve 2:00)
      ↓
Gemini AI – parsování jména, adresy, telefonu, typu požadavku
      ↓
Google Sheets – záznam zákazníka s ID, adresou, Google Maps odkazem
      ↓
Google Kontakty – nový kontakt se štítkem stavu (Nový / Domluveno / ...)
```

---

## Požadavky

- Google účet s přístupem ke Google Sheets, Gmail a Google Kontakty
- [Google AI Studio](https://aistudio.google.com) – API klíč pro Gemini
- Aplikace pro přeposílání SMS do Gmailu (např. SMS Forwarder, Tasker)

---

## Instalace

### 1. Vytvoř Google Spreadsheet

Vytvoř nový Google Sheets dokument. Z URL zkopíruj jeho ID (část mezi `/d/` a `/edit`).

### 2. Vytvoř Apps Script projekt

Otevři spreadsheet → **Rozšíření → Apps Script**. Smaž výchozí kód a vlož obsah souboru `zapoy_crm.js`.

### 3. Nastav SHEET_ID v CONFIG

```javascript
const CONFIG = {
  SHEET_ID: 'TVOJE_ID_SPREADSHEET',
  ...
};
```

### 4. Povol Google People API

V Apps Script editoru klikni na **Služby (ikona +)** → najdi **Google People API** → klikni **Přidat**.

### 5. Ulož API klíč

Spusť funkci `nastavitKlic()` – zobrazí dialog pro zadání Gemini API klíče. Klíč se uloží bezpečně do Script Properties (není viditelný v kódu).

### 6. Nastav Gmail štítky

V Gmailu vytvoř štítek `sms-zakaznici`. Nastav SMS Forwarder aby přeposílal zprávy na tvůj Gmail s tímto štítkem. Štítek `sms-chyba` se vytvoří automaticky.

### 7. Nastav trigger

Spusť funkci `nastavTrigger()` – nastaví automatické spouštění každý den ve 2:00.

---

## Struktura dat

### Google Sheets – list „Zákazníci"

| Sloupec | Popis |
|---|---|
| ID | Unikátní ID podle kraje a roku (např. `MS-26-0001`) |
| Datum | Datum přijetí SMS |
| Jméno / Příjmení | Parsováno z textu SMS |
| Telefon | Mezinárodní formát (+420...) |
| Ulice / Město / PSČ | Adresa zákazníka |
| Typ | žaluzie / sítě / servis / jiné |
| Dostupnost / Nedostupnost | Kdy zákazník může / nemůže |
| Stav | Aktuální stav obchodního případu |
| Google Maps | Klikatelný odkaz na adresu |
| Contact ID | Odkaz na záznam v Google Kontaktech |

### Formát ID

ID se generuje podle PSČ zákazníka:

```
MS-26-0001
│  │  └── pořadové číslo (4 cifry)
│  └───── rok (2 cifry)
└──────── kód kraje
```

| Kód | Kraj |
|---|---|
| PR | Praha |
| SC | Středočeský |
| JC | Jihočeský + Plzeňský |
| KA | Karlovarský + Ústecký |
| LI | Liberecký + Královéhradecký |
| JM | Jihomoravský |
| MS | Moravskoslezský |
| VY | Vysočina + Pardubický |
| ZAP | Fallback – PSČ neznámé |

### Stavy zákazníka

Každý zákazník v Google Kontaktech dostane štítek stavu:

- **Nový** – čerstvá poptávka
- **Domluveno** – dohodnutá návštěva / zaměření
- **Objednáno** – zákazník objednal
- **Hotovo** – zakázka dokončena
- **Zrušeno** – zákazník zrušil nebo neodpovídá

---

## Funkce skriptu

| Funkce | Popis |
|---|---|
| `zpracujNoveSMS()` | Hlavní funkce – spouští se triggerem každý den ve 2:00 |
| `opakujChyboveSMS()` | Ruční retry chybových SMS ze štítku `sms-chyba` |
| `seskupZakaznikyPodlePSC()` | Vytvoří list „Plán tras" seskupený podle PSČ oblasti |
| `nastavitKlic()` | Uloží Gemini API klíč do Script Properties |
| `nastavTrigger()` | Nastaví denní trigger ve 2:00 |
| `diagnostika()` | Zkontroluje API klíč, štítky a tabulku |
| `diagnostikaZapisu()` | Otestuje celý pipeline na testovací SMS |

---

## Bezpečnost dat

- `msg.markRead()` se volá **pouze po úspěšném zápisu do tabulky** – žádná SMS se neztrácí
- Pokud AI parsování selže, zpráva dostane štítek `sms-chyba` a zůstane nepřečtená
- Pokud selže vytvoření kontaktu, data jsou zachována v tabulce
- Každá chyba se loguje do listu **Chyby & Logy** s časem a textem SMS
- Chybové SMS lze kdykoli znovu zpracovat funkcí `opakujChyboveSMS()`
- API klíč je uložen v Script Properties, není součástí kódu

---

## Model AI

Skript používá **Gemini 2.5 Flash Lite** (`gemini-2.5-flash-lite`) přes Google AI API.

---

## Řešení problémů

**429 – Rate limit**
Překročen limit požadavků. Skript má automatické čekání mezi SMS (3s). Při opakovaném problému zkontroluj billing v Google AI Studio.

**503 – Unavailable**
Gemini server je dočasně přetížený. Zpráva zůstane ve štítku `sms-chyba` a lze ji zpracovat přes `opakujChyboveSMS()` později.

**Empty response – People API**
People API není povoleno. V Apps Script editoru: **Služby → Google People API → Přidat**.

**ID začíná ZAP místo kódu kraje**
AI nevytáhla PSČ z SMS. Zákazník ho v SMS neuvedl, nebo bylo ve špatném formátu.