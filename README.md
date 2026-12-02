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
| GET | `/api/raw` | Rå MG-data til fejlsøgning |

Kommandoer: `lock`, `unlock`, `climate_start {temp}`, `climate_stop`, `defrost`, `rear_defrost {on}`,
`seat_heat {side, level}`, `steering_heat {on}`, `windows {action: close|vent|open}`,
`tailgate_open`, `tailgate_close`, `find`, `find_stop`, `charge_start`, `charge_stop`,
`charge_limit {percent}`.

## Datakilder
- Elpriser og ugeprognose: [elpriser.org](https://elpriser.org) (spotpris fra Energinet / Nord Pool)
- Netselskab-opslag: elpriser.org + Energinets Energi Data Service

## Næste trin
- Easee-styring: start/pause efter den billigste plan (Worker med cron)
- Elselskabets tillæg automatisk fra elpris.dk
