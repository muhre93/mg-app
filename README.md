# MG-app

Egen app til MG S6 EV: status, fjernstyring, elpriser og (snart) smart opladning med Easee.

- **App:** `index.html` (PWA, kører på GitHub Pages)
- **Worker:** `worker/worker.js` (Cloudflare Worker, der taler med MG iSMART)

Uofficielt: bygget efter open source-projektet [SAIC-iSmart-API](https://github.com/SAIC-iSmart-API).
MG kan ændre deres API, og så kan dele holde op med at virke.

## Opsætning

### 1. Worker (Cloudflare)
1. Åbn din Worker i Cloudflare → **Edit code**.
2. Erstat alt med indholdet af `worker/worker.js` → **Deploy**.
3. Under **Settings → Variables and Secrets** skal disse findes, alle som typen **Secret**:
   - `MG_USER` – e-mail på den ekstra iSMART-konto
   - `MG_PASS` – adgangskoden
   - `ACCESS_KEY` – langt, hemmeligt kodeord
   - `EASEE_USER` / `EASEE_PASS` – login til Easee-appen (til smart opladning og statistik)
   - `ELOVERBLIK_TOKEN` – token fra eloverblik.dk (Min profil → Datadeling) til fanen Overblik
   - `ELOVERBLIK_MP` – valgfri: målepunkt-ID (18 cifre), hvis kontoen har flere målere
4. **Lager:** Storage & databases → Workers KV → opret `MG_DATA`. Workeren → Settings → Bindings → KV namespace, variabelnavn `DATA`.
5. **Minut-trigger:** Workeren → Settings → Trigger Events → Cron `* * * * *` (fuld kørsel hvert kvarter, ellers kun et hurtigt kig på laderen).

Hvert kvarter læser Workeren bilens seneste status fra MG's servere (vækker ikke bilen),
fører turlog, starter planlagt opvarmning, måler Easee-energien og pauser/starter
laderen efter den billigste plan. Den henter også selv husets forbrug fra Eloverblik
(højst hver 3. time, indtil gårsdagen er komplet), så Overblik har data uden at appen åbnes.

### 2. App (GitHub Pages)
Repo → **Settings → Pages** → Source: *Deploy from a branch* → `main` / `(root)`.
Appen ligger derefter på `https://muhre93.github.io/mg-app/`.

### 3. Telefonen
Åbn adressen i Chrome → menu → **Installer app / Føj til startskærm**.
Første gang beder appen om Worker-adressen og `ACCESS_KEY`. De gemmes kun på telefonen –
aldrig i repoet, som er offentligt.

## Worker-API
| Metode | Sti | Hvad |
|---|---|---|
| GET | `/api/status` | Seneste kendte status (vækker ikke bilen) |
| POST | `/api/refresh` | Vækker bilen og henter frisk status |
| POST | `/api/command` | `{ "cmd": "lock" }` osv. |
| POST | `/api/depart` | Opvarmning med gemte klimavalg |
| GET | `/api/data` | Indstillinger, ladeplan, Easee, ture, statistik (`?live=1` = frisk Easee) |
| POST | `/api/settings` | Gem indstillinger (delvist) |
| POST | `/api/plan` | `{ "hours": 6\|12\|18\|24 }` eller `{ "mode": "now"\|"off" }` |
| GET | `/api/usage` | Husets forbrug og pris fra Eloverblik: `?preset=yesterday\|3d\|7d\|30d` eller `?from=YYYY-MM-DD&to=YYYY-MM-DD` |
| POST | `/api/tick` | Kør kvarterets opgaver med det samme (test) |
| GET | `/api/raw` | Rå MG-data til fejlsøgning |

Kommandoer: `lock`, `unlock`, `climate_start {temp}`, `climate_stop`, `defrost`, `rear_defrost {on}`,
`seat_heat {side, level}`, `steering_heat {on}`, `windows {action: close|vent|open}`,
`tailgate_open`, `tailgate_close`, `find`, `find_stop`, `charge_start`, `charge_stop`,
`charge_limit {percent}`, `battery_heat {on}`.

MG S6 kan kun styre alle fire ruder samlet (luk / udluft / åbn).

## Datakilder
- Elpriser og ugeprognose: [elpriser.org](https://elpriser.org) (spotpris fra Energinet / Nord Pool)
- Netselskab-opslag: elpriser.org + Energinets Energi Data Service
- Husets forbrug: Eloverblik (DataHub), typisk 1–2 dage forsinket; historiske timepriser fra elpriser.org med de tariffer, der gjaldt på dagen

## Næste trin
- Elselskabets tillæg automatisk fra elpris.dk
