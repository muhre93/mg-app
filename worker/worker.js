// MG-app Worker (v3)
// Taler med MG iSMART (Europa) og Easee på vegne af appen, og kører selv i baggrunden:
// planlagt klima, turlog, smart opladning efter elprisen og ladestatistik.
// MG-delen er bygget efter open source-projektet SAIC-iSmart-API (saic-python-client-ng).
// Uofficielt – MG kan ændre deres API.
//
// Opsætning i Cloudflare:
//   Secrets:  MG_USER, MG_PASS, ACCESS_KEY, EASEE_USER, EASEE_PASS, ELOVERBLIK_TOKEN (+ valgfri ELOVERBLIK_MP)
//   KV:       binding "DATA" -> namespace MG_DATA
//   Cron:     * * * * *   (fuld kørsel hvert kvarter, let tjek af laderen hvert minut)
//
// Endpoints (alle kræver headeren x-access-key, eller ?key= for GET):
//   GET  /api/status    seneste kendte bilstatus (vækker ikke bilen)
//   POST /api/refresh   vækker bilen og henter frisk status
//   POST /api/command   { "cmd": "...", ... } fjernstyring
//   POST /api/depart    "Klar til afgang" med de gemte klima-indstillinger
//   GET  /api/data      indstillinger, ladeplan, Easee-status, ture og statistik
//   POST /api/settings  gem indstillinger (delvis opdatering)
//   POST /api/plan      { "hours": 6|12|18|24 } eller { "mode": "now" | "off" }
//   GET  /api/raw       rå MG-data til fejlsøgning

const BASE_URI = "https://gateway-mg-eu.soimt.com/api.app/v1/";
const TENANT_ID = "459771";
const REGION = "eu";
const DEVICE_APP_ID = "com.saicmotor.europecar";
const USER_AGENT = "Europe/2.1.0 (iPad; iOS 18.5; Scale/2.00)";
const EASEE = "https://api.easee.com";
const TZ = "Europe/Copenhagen";
const QUARTER = 15 * 60 * 1000;

// =====================================================================
// Kryptografi (som MG-appen)
// =====================================================================
const enc = new TextEncoder();
const dec = new TextDecoder();
const toHex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
const fromHex = (hex) => new Uint8Array(hex.match(/../g).map((h) => parseInt(h, 16)));
const digestHex = async (alg, text) => toHex(await crypto.subtle.digest(alg, enc.encode(text)));
const md5 = (t) => digestHex("MD5", t);
const sha1 = (t) => digestHex("SHA-1", t);
const sha256 = (t) => digestHex("SHA-256", t);
const b64 = (bytes) => btoa(String.fromCharCode(...bytes));

async function aesEncryptHex(text, keyHex, ivHex) {
  const key = await crypto.subtle.importKey("raw", fromHex(keyHex), "AES-CBC", false, ["encrypt"]);
  return toHex(await crypto.subtle.encrypt({ name: "AES-CBC", iv: fromHex(ivHex) }, key, enc.encode(text)));
}
async function aesDecryptHex(hex, keyHex, ivHex) {
  const key = await crypto.subtle.importKey("raw", fromHex(keyHex), "AES-CBC", false, ["decrypt"]);
  return dec.decode(await crypto.subtle.decrypt({ name: "AES-CBC", iv: fromHex(ivHex) }, key, fromHex(hex)));
}
async function hmacSha256Hex(keyText, msg) {
  const key = await crypto.subtle.importKey("raw", enc.encode(keyText), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return toHex(await crypto.subtle.sign("HMAC", key, enc.encode(msg)));
}
function normalizeContentType(ct) {
  if (!ct) return "application/json";
  if (ct.includes("multipart")) return "multipart/form-data";
  if (ct.includes("x-www-form-urlencoded")) return "application/x-www-form-urlencoded";
  return "application/json";
}

async function encryptRequest({ path, contentType, body, userToken = "", ts = Date.now() }) {
  const currentTs = String(ts);
  const ct = normalizeContentType(contentType);
  const content = (body || "").trim();
  const key = await md5((await md5(path + TENANT_ID + userToken + "app")) + currentTs + "1" + ct);
  const iv = await md5(currentTs);
  const encrypted = content ? await aesEncryptHex(content, key, iv) : "";
  const verification = await hmacSha256Hex(
    await md5(key + currentTs),
    path + TENANT_ID + userToken + "app" + currentTs + "1" + ct + encrypted
  );
  const headers = {
    "User-Agent": USER_AGENT,
    "Content-Type": `${ct};charset=utf-8`,
    Accept: "application/json",
    REGION,
    "APP-SEND-DATE": currentTs,
    "APP-CONTENT-ENCRYPTED": "1",
    "tenant-id": TENANT_ID,
    "User-Type": "app",
    "APP-LANGUAGE-TYPE": "en",
    "APP-VERIFICATION-STRING": verification,
    "ORIGINAL-CONTENT-TYPE": ct,
  };
  if (userToken) headers["blade-auth"] = userToken;
  return { headers, body: encrypted || undefined };
}

async function decryptResponse(text, headers) {
  const content = text.trim();
  const sendDate = headers.get("APP-SEND-DATE");
  const origCt = headers.get("ORIGINAL-CONTENT-TYPE");
  if (!content || !sendDate || !origCt || content.startsWith("{")) return content;
  return aesDecryptHex(content, await md5(sendDate + "1" + origCt), await md5(sendDate));
}

// =====================================================================
// MG API
// =====================================================================
class AppError extends Error {
  constructor(msg, status = 502) {
    super(msg);
    this.status = status;
  }
}

async function apiCall(method, path, { params, form, json, token = "", extraHeaders = {} } = {}) {
  let fullPath = "/" + path.replace(/^\//, "");
  if (params) fullPath += "?" + new URLSearchParams(params).toString();
  let rawBody = "";
  let contentType;
  if (form) {
    rawBody = new URLSearchParams(form).toString();
    contentType = "application/x-www-form-urlencoded";
  } else if (json) {
    rawBody = JSON.stringify(json);
    contentType = "application/json";
  }
  const { headers, body } = await encryptRequest({ path: fullPath, contentType, body: rawBody, userToken: token });
  const res = await fetch(BASE_URI + fullPath.slice(1), { method, headers: { ...headers, ...extraHeaders }, body });
  const text = await res.text();
  const plain = res.ok ? await decryptResponse(text, res.headers) : text;
  let data;
  try {
    data = JSON.parse(plain);
  } catch {
    throw new AppError(`MG svarede ikke med JSON (HTTP ${res.status})`);
  }
  return { status: res.status, eventId: res.headers.get("event-id"), data };
}

const isAuthError = (r) => [401, 403].includes(r.status) || [401, 403].includes(r.data?.code);

function check(r, what) {
  if (isAuthError(r)) throw new AppError(`${what}: MG afviste login`, 401);
  if (r.data?.code !== 0) throw new AppError(`${what}: ${r.data?.message || "ukendt fejl"} (kode ${r.data?.code})`);
  return r.data.data;
}

// Genbruges så længe Workeren er varm
let session = { token: null, expires: 0, vin: null, vinHash: null, car: null };

async function mgLogin(env) {
  const deviceId = "simulator*********************************************" + Math.floor(Date.now() / 1000);
  const r = await apiCall("POST", "/oauth/token", {
    form: {
      grant_type: "password",
      username: env.MG_USER,
      password: await sha1(env.MG_PASS),
      scope: "all",
      deviceId: `${deviceId}###${DEVICE_APP_ID}`,
      deviceType: "0",
      language: "EN",
      loginType: "2",
    },
    extraHeaders: { Authorization: "Basic c3dvcmQ6c3dvcmRfc2VjcmV0" },
  });
  const data = check(r, "Login");
  if (!data?.access_token) throw new AppError("Login: ingen adgangsnøgle fra MG", 401);
  session.token = data.access_token;
  session.expires = Date.now() + Math.max(60, (data.expires_in || 3600) - 300) * 1000;
}

async function ensureSession(env) {
  if (!session.token || Date.now() > session.expires) await mgLogin(env);
  if (!session.vin) {
    const list = check(await apiCall("GET", "/vehicle/list", { token: session.token }), "Billiste");
    const cars = list?.vinList || [];
    if (!cars.length) throw new AppError("Kontoen har ingen biler. Del bilen med kontoen i iSMART-appen.", 404);
    const car = cars.find((c) => c.isCurrentVehicle) || cars[0];
    session.vin = car.vin;
    session.vinHash = await sha256(car.vin);
    session.car = { model: [car.brandName, car.modelName].filter(Boolean).join(" "), color: car.colorName, series: car.series };
  }
}

async function withSession(env, fn) {
  await ensureSession(env);
  try {
    return await fn();
  } catch (e) {
    if (e.status === 401) {
      session = { token: null, expires: 0, vin: null, vinHash: null, car: null };
      await ensureSession(env);
      return fn();
    }
    throw e;
  }
}

// MG's "event-id"-mønster: første svar er ofte "arbejder på det", så der spørges igen
async function callWithEventId(method, path, { params, json, delayMs = 3000, maxMs = 28000, maxPolls = 12 } = {}) {
  const started = Date.now();
  let eventId = "0";
  for (let poll = 1; ; poll++) {
    const r = await apiCall(method, path, { params, json, token: session.token, extraHeaders: { "event-id": eventId } });
    if (isAuthError(r)) throw new AppError("MG afviste login", 401);
    const code = r.data?.code;
    if (code === 0 && "data" in r.data) return r.data.data;
    if (code === 0 && method === "POST" && !r.eventId) return null;
    if ([2, 3, 7].includes(code)) throw new AppError(`${r.data?.message || "MG afviste kaldet"} (kode ${code})`);
    if (r.eventId && !("data" in r.data)) eventId = r.eventId;
    else if (code !== 0 && eventId === "0") throw new AppError(`${r.data?.message || "ukendt fejl"} (kode ${code})`);
    if (Date.now() - started > maxMs || poll >= maxPolls) {
      throw new AppError("Bilen svarede ikke i tide. Den kan være uden forbindelse.", 504);
    }
    await new Promise((res) => setTimeout(res, delayMs));
  }
}

async function getCachedStatus() {
  return check(
    await apiCall("GET", "/vehicle/status/cache", { params: { vin: session.vinHash, vehStatusReqType: "2" }, token: session.token }),
    "Status"
  );
}

// =====================================================================
// MG-data til appens format
// =====================================================================
const div10 = (v) => (v === null || v === undefined || v < 0 ? null : Math.round(v) / 10);
const TARGET_SOC = { 1: 40, 2: 50, 3: 60, 4: 70, 5: 80, 6: 90, 7: 100 };
const TARGET_CODE = { 40: 1, 50: 2, 60: 3, 70: 4, 80: 5, 90: 6, 100: 7 };
const tyre = (v) => (v >= 1 && v <= 255 ? Math.round(v * 4) / 100 : null);
const bin = (v) => (v === undefined || v === null ? null : v !== 0);
// MG sender temperaturer med en forskydning; ugyldige værdier (-128 o.l.) filtreres fra
const temp = (v) => (typeof v === "number" && v > -60 && v < 90 ? v : null);

// MG sender nogle gange "ukendt"-værdier (fx kilometertal 268.435.780, når bilen sover).
// Som open source-gatewayen stoler vi kun på døre, ruder, lås og dæk, når kilometertallet er gyldigt.
const validMileageRaw = (v) => typeof v === "number" && v >= 1 && v < 10_000_000; // < 1 mio. km
const validTime = (v) => typeof v === "number" && v > 1_500_000_000 && v < 2_147_483_647;

function summarize(src) {
  const b = src?.basicVehicleStatus || {};
  const m = src?.chrgMgmtData || {};
  const pos = src?.gpsPosition?.wayPoint?.position;
  const trusted = validMileageRaw(b.mileage);
  // MG udelader felter med værdien 0 (lukket). Når statussen er gyldig, betyder et manglende felt derfor lukket.
  const t = (v) => (trusted ? (v === undefined || v === null ? false : v !== 0) : null);
  const assumedClosed = trusted
    ? ["driverDoor", "passengerDoor", "rearLeftDoor", "rearRightDoor", "bootStatus", "bonnetStatus", "driverWindow", "passengerWindow", "rearLeftWindow", "rearRightWindow"].filter((k) => b[k] === undefined || b[k] === null)
    : [];
  const windows = { driver: t(b.driverWindow), passenger: t(b.passengerWindow), rearLeft: t(b.rearLeftWindow), rearRight: t(b.rearRightWindow), sunroof: t(b.sunroofStatus) };
  const doors = { driver: t(b.driverDoor), passenger: t(b.passengerDoor), rearLeft: t(b.rearLeftDoor), rearRight: t(b.rearRightDoor), boot: t(b.bootStatus), bonnet: t(b.bonnetStatus) };
  const soc = typeof m.bmsPackSOCDsp === "number" && m.bmsPackSOCDsp >= 0 && m.bmsPackSOCDsp <= 1000 ? m.bmsPackSOCDsp / 10 : null;
  // Rækkevidde: brug bilens egen el-rækkevidde (km); ellers fuelRangeElec/10, men kun hvis den er troværdig
  let rangeKm = typeof m.imcuVehElecRng === "number" && m.imcuVehElecRng > 0 && m.imcuVehElecRng < 1500 ? m.imcuVehElecRng : null;
  if (rangeKm == null && trusted && typeof b.fuelRangeElec === "number" && b.fuelRangeElec > 0 && b.fuelRangeElec < 15000) {
    const r = b.fuelRangeElec / 10;
    if (!(soc != null && soc >= 20 && r < soc * 0.5)) rangeKm = r;
  }
  const tyreOk = (v) => { const x = trusted ? tyre(v) : null; return x != null && x >= 1.2 && x <= 4.5 ? x : null; };
  return {
    car: session.car,
    trusted,
    assumedClosed,
    statusTime: validTime(src?.statusTime) ? src.statusTime * 1000 : null,
    online: src?.onlineStatus ?? null,
    soc,
    rangeKm,
    mileageKm: trusted ? Math.round(b.mileage) / 10 : null,
    locked: trusted && b.lockStatus !== undefined ? b.lockStatus === 1 : null,
    windows,
    anyWindowOpen: Object.values(windows).some((v) => v === true),
    doors,
    anyDoorOpen: Object.values(doors).some((v) => v === true),
    tyresBar: { frontLeft: tyreOk(b.frontLeftTyrePressure), frontRight: tyreOk(b.frontRightTyrePressure), rearLeft: tyreOk(b.rearLeftTyrePressure), rearRight: tyreOk(b.rearRightTyrePressure) },
    interiorTemp: temp(b.interiorTemperature),
    exteriorTemp: null, // din S6 har ikke udetemperatur (EXTEMP=0)
    climateOn: trusted && b.remoteClimateStatus ? b.remoteClimateStatus > 0 : false,
    seatHeat: { left: trusted ? b.frontLeftSeatHeatLevel ?? null : null, right: trusted ? b.frontRightSeatHeatLevel ?? null : null },
    steeringHeat: trusted && b.steeringHeatLevel ? b.steeringHeatLevel > 0 : false,
    battery12v: trusted && b.batteryVoltage > 80 && b.batteryVoltage < 160 ? b.batteryVoltage / 10 : null,
    charging: [1, 3, 10, 12].includes(m.bmsChrgSts),
    chargeStatusCode: m.bmsChrgSts ?? null,
    // Ladeeffekt målt i bilen: spænding (0,25 V) × strøm (0,05 A, forskudt 1000 A)
    packKw: m.bmsPackVol > 0 && m.bmsPackCrnt > 0 && m.bmsPackVol < 4000 ? Math.round(Math.abs((m.bmsPackCrnt * 0.05 - 1000) * m.bmsPackVol * 0.25) / 100) / 10 : null,
    targetSoc: TARGET_SOC[m.bmsOnBdChrgTrgtSOCDspCmd] ?? null,
    location: pos && pos.latitude && Math.abs(pos.latitude) <= 90e6 && Math.abs(pos.longitude) <= 180e6 ? { lat: pos.latitude / 1e6, lon: pos.longitude / 1e6 } : null,
  };
}

// Udfylder felter fra en ugyldig status med sidste gyldige værdier, markeret som gamle
const STICKY = ["mileageKm", "locked", "windows", "anyWindowOpen", "doors", "anyDoorOpen", "tyresBar", "battery12v", "seatHeat"];
function withLastGood(status, lastGood) {
  if (status.trusted || !lastGood) return status;
  const out = { ...status, staleFrom: lastGood.statusTime || lastGood.savedAt || null };
  for (const k of STICKY) out[k] = lastGood[k];
  // ældre gemte statusser kan have null for felter MG udelod (= lukket)
  for (const g of ["doors", "windows"]) if (out[g]) out[g] = Object.fromEntries(Object.entries(out[g]).map(([k, v]) => [k, v ?? false]));
  if (out.rangeKm == null) out.rangeKm = lastGood.rangeKm;
  return out;
}
// ---------- Batteri-% ----------
// MG's gemte status fryser batteri og rækkevidde på den værdi, bilen havde, da den sidst ladede eller blev vækket –
// også selvom kilometertallet følger med. Derfor holdes der øje med, om bilen har kørt, uden at batteriet har flyttet sig.
// db.socBase = {v, km, at}: den rå værdi fra MG og kilometertallet, da den sidst ændrede sig
// db.socLive = {soc, rangeKm, km, at}: sidst målt direkte hos bilen
function trackSoc(db, status) {
  if (status.soc == null || !status.trusted || status.mileageKm == null) return;
  const b = db.socBase, full = db.easee?.connected && db.easee.opMode === 4;
  if (b && b.v === status.soc && !full) return;
  if (b && b.v === status.soc && b.km === status.mileageKm) return;
  let km = status.mileageKm;
  if (!b) for (let i = db.log.length - 1; i >= 0 && db.log[i].soc === status.soc; i--) km = db.log[i].km; // første gang: find tilbage i loggen
  db.socBase = { v: status.soc, km, at: Date.now() };
}
// kWh pr. km fra de ture, hvor batteriet faktisk har flyttet sig
function kwhPerKm(db, settings) {
  const ts = enrichTrips(db, settings).filter((t) => t.kwh > 0 && t.km > 5);
  const km = ts.reduce((a, t) => a + t.km, 0), k = ts.reduce((a, t) => a + t.kwh, 0);
  return km > 30 ? Math.min(0.35, Math.max(0.13, k / km)) : 0.21;
}
// Mens bilen lader hjemme, står MG's tal tit stille hele natten. Læg den strøm til, laderen har givet siden sidste måling.
function fixSoc(status, db, settings) {
  const s = driveSoc(status, db, settings);
  if (s.soc == null || !db.easee?.connected || !db.socBase) return s;
  const now = Date.now(), cap = Number(settings.capKwh) || 74, limit = (s.targetSoc || 100) - 0.5; // først helt fuld, når bilen eller laderen siger det
  const add = (sumKw(db.kwLog || [], Math.max(socKnownAt(db), db.plugAt || 0), now) / chargeFactor(db, cap) / cap) * 100;
  if (!(add > 0.3) || s.soc >= limit) return s;
  const soc = Math.round(Math.min(limit, s.soc + add) * 10) / 10;
  return { ...s, soc, socBefore: s.soc, rangeBefore: s.rangeKm, rangeKm: s.rangeKm && s.soc ? Math.round((s.rangeKm * soc) / s.soc) : s.rangeKm };
}
function driveSoc(status, db, settings) {
  const b = db.socBase, km = status.mileageKm ?? db.lastGood?.mileageKm;
  if (!b || status.soc == null || km == null || status.soc !== b.v) return status;
  const live = db.socLive && db.socLive.at > b.at ? db.socLive : null;
  const ref = live ? { soc: live.soc, km: live.km, range: live.rangeKm } : { soc: b.v, km: b.km, range: status.rangeKm };
  const driven = km - ref.km;
  if (driven < 3) return live ? { ...status, soc: live.soc, rangeKm: live.rangeKm ?? status.rangeKm } : status;
  const soc = Math.max(1, Math.round((ref.soc - ((driven * kwhPerKm(db, settings)) / (Number(settings.capKwh) || 74)) * 100) * 10) / 10);
  return { ...status, soc, socEst: true, socDriven: Math.round(driven), rangeKm: ref.range && ref.soc ? Math.round((ref.range * soc) / ref.soc) : status.rangeKm };
}
// Et målt tal direkte fra bilen; samme tal som det frosne efter mange kilometer er ikke en måling
// Ladning ude: hvad batteriet stod på, før den gik i gang (Easee-laderen ser kun opladning hjemme)
const DC_LOSS = 0.95; // ca. 5 % af strømmen fra en lynlader når ikke batteriet
function trackOut(out, m, km, before, est, home, now) {
  const same = out && out.km === km && now - out.at < 6 * 3600e3;
  if (home) return null;
  if (!m.charging) return same ? { ...out, on: false } : null;
  if (same) return { ...out, on: true, at: now };
  const known = before != null && before <= m.soc;
  return { start: now, soc: known ? before : m.soc, est: known ? Boolean(est) : true, km, at: now, on: true, n: 0 };
}
function rememberLive(db, live, km) {
  if (live?.soc == null || km == null || !db.socBase) return false;
  if (live.soc === db.socBase.v && km - db.socBase.km >= 5) return false;
  db.socLive = { soc: live.soc, rangeKm: live.rangeKm, km, at: Date.now() };
  return true;
}

async function rememberGood(env, status) {
  if (!env.DATA || !status?.trusted) return;
  const db = { ...emptyDb(), ...(await kvGet(env, "db", {})) };
  // Samme status som sidst: skriv ikke igen (appen spørger op til hvert 20. sekund, og hver skrivning kan overhale kvarterskørslen)
  if (db.lastGood && status.statusTime && db.lastGood.statusTime === status.statusTime) return;
  db.lastGood = { ...status, savedAt: status.statusTime || Date.now() };
  await kvPut(env, "db", db);
}

// =====================================================================
// Fjernkommandoer
// =====================================================================
const P = (id, bytes) => ({ paramId: id, paramValue: b64(bytes) });
const END = P(255, [0, 0, 0, 0]);
const control = (type, params, opts = {}) =>
  callWithEventId("POST", "/vehicle/control", {
    json: { rvcParams: params, rvcReqType: type, vin: session.vinHash },
    delayMs: 1500,
    ...opts,
  });
const tempIdx = (c) => 2 + Math.min(28, Math.max(16, Math.round(Number(c) || 22))) - 16;

const COMMANDS = {
  lock: (b, o) => control("1", null, o),
  unlock: (b, o) => control("2", [P(4, [0]), P(5, [0]), P(6, [0]), P(7, [3]), END], o),
  tailgate_open: (b, o) => control("9", [P(31, [1])], o),
  tailgate_close: (b, o) => control("9", [P(31, [2])], o),
  find: (b, o) => control("0", [P(1, [1]), P(2, [1]), P(3, [1]), END], o),
  find_stop: (b, o) => control("0", [P(1, [0]), P(2, [0]), P(3, [0]), END], o),
  climate_start: (b, o) => control("6", [P(19, [2]), P(20, [tempIdx(b.temp)]), END], o),
  climate_stop: (b, o) => control("6", [P(19, [0]), P(22, [0]), END], o),
  defrost: (b, o) => control("6", [P(19, [5]), P(20, [8]), P(22, [1]), END], o),
  seat_heat: (b, o) => {
    const level = Math.min(3, Math.max(0, Number(b.level) || 0));
    return control("5", [P(b.side === "right" ? 18 : 17, [level]), END], o);
  },
  steering_heat: (b, o) => control("8", [P(24, [b.on ? 1 : 0]), END], o),
  rear_defrost: (b, o) => control("32", [P(23, [b.on ? 1 : 0]), END], o),
  windows: (b, o) => {
    // MG S6 kan kun styre alle fire ruder samlet (0 luk, 1 udluft, 2 åbn)
    const action = { close: 0, vent: 1, open: 2 }[b.action];
    if (action === undefined) throw new AppError("Ukendt vindueshandling", 400);
    return control("3", [P(8, [0]), P(9, [1]), P(10, [1]), P(11, [1]), P(12, [1]), P(13, [action])], o);
  },
  battery_heat: (b, o) =>
    callWithEventId("POST", "/vehicle/charging/ptcHeat", { json: { ptcHeatReq: b.on ? 1 : 2, vin: session.vinHash }, ...o }),
  charge_start: (b, o) =>
    callWithEventId("POST", "/vehicle/charging/control", {
      json: { chrgCtrlReq: 1, tboxEleccLckCtrlReq: 0, tboxV2XReq: 0, vin: session.vinHash },
      ...o,
    }),
  charge_stop: (b, o) =>
    callWithEventId("POST", "/vehicle/charging/control", {
      json: { chrgCtrlReq: 2, tboxEleccLckCtrlReq: 0, tboxV2XReq: 0, vin: session.vinHash },
      ...o,
    }),
  charge_limit: (b, o) => {
    const code = TARGET_CODE[b.percent];
    if (!code) throw new AppError("Ladegrænse skal være 40, 50, 60, 70, 80, 90 eller 100", 400);
    return callWithEventId("POST", "/vehicle/charging/setting", {
      json: { altngChrgCrntReq: 0, onBdChrgTrgtSOCReq: code, tboxV2XSpSOCReq: 0, vin: session.vinHash },
      ...o,
    });
  },
};

// Ét trin i opvarmningen. Afviser MG login (fx fordi MG-appen har logget ind imens), logges der ind igen og trinnet prøves én gang til
async function runStep(env, cmd, body, opts) {
  try {
    return await COMMANDS[cmd](body, opts);
  } catch (e) {
    if (e.status !== 401 || !env) throw e;
    session = { token: null, expires: 0, vin: null, vinHash: null, car: null };
    await ensureSession(env);
    return COMMANDS[cmd](body, opts);
  }
}

// "Klar til afgang": kører de valgte trin efter hinanden. Fejl i ét trin stopper ikke resten.
async function runDeparture(env, profile) {
  const p = { ...DEFAULT_SETTINGS.depart, ...(profile || {}) };
  const fast = { maxPolls: 4, delayMs: 2000 };
  const steps = [];
  if (p.frontDefrost) steps.push(["defrost", {}]);
  else steps.push(["climate_start", { temp: p.temp }]);
  if (p.seatLeft > 0) steps.push(["seat_heat", { side: "left", level: p.seatLeft }]);
  if (p.seatRight > 0) steps.push(["seat_heat", { side: "right", level: p.seatRight }]);
  if (p.steering) steps.push(["steering_heat", { on: true }]);
  if (p.rearDefrost) steps.push(["rear_defrost", { on: true }]);
  if (p.batteryHeat) steps.push(["battery_heat", { on: true }]);
  const results = [];
  for (const [cmd, body] of steps) {
    try {
      const r = await runStep(env, cmd, body, fast);
      results.push({ cmd, ok: !r?.failureType });
    } catch (e) {
      // Et timeout betyder ofte bare, at bilen ikke nåede at bekræfte i tide
      results.push({ cmd, ok: e.status === 504 ? null : false, error: e.message });
    }
  }
  return results;
}

// Stopper opvarmningen: klima, og de ekstra trin der var valgt
async function stopDeparture(env, profile) {
  const p = { ...DEFAULT_SETTINGS.depart, ...(profile || {}) };
  const fast = { maxPolls: 4, delayMs: 2000 };
  const steps = [["climate_stop", {}]];
  if (p.seatLeft > 0) steps.push(["seat_heat", { side: "left", level: 0 }]);
  if (p.seatRight > 0) steps.push(["seat_heat", { side: "right", level: 0 }]);
  if (p.steering) steps.push(["steering_heat", { on: false }]);
  if (p.rearDefrost) steps.push(["rear_defrost", { on: false }]);
  if (p.batteryHeat) steps.push(["battery_heat", { on: false }]);
  const results = [];
  for (const [cmd, body] of steps) {
    try { await runStep(env, cmd, body, fast); results.push({ cmd, ok: true }); }
    catch (e) { results.push({ cmd, ok: e.status === 504 ? null : false, error: e.message }); }
  }
  return results;
}

// =====================================================================
// Tid (dansk tid uanset Cloudflares UTC)
// =====================================================================
function localParts(ms) {
  const f = new Intl.DateTimeFormat("en-GB", {
    timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", weekday: "short", hourCycle: "h23",
  }).formatToParts(new Date(ms));
  const g = (t) => f.find((x) => x.type === t)?.value;
  const wd = { Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6, Sun: 7 }[g("weekday")];
  return { y: +g("year"), m: +g("month"), d: +g("day"), h: +g("hour"), min: +g("minute"), wd, date: `${g("year")}-${g("month")}-${g("day")}` };
}
// Dansk lokal tid -> epoch ms
function localToUtc(y, m, d, h = 0, min = 0) {
  const guess = Date.UTC(y, m - 1, d, h, min);
  const p = localParts(guess);
  const asIfUtc = Date.UTC(p.y, p.m - 1, p.d, p.h, p.min);
  return guess - (asIfUtc - guess);
}

// =====================================================================
// Lager (KV)
// =====================================================================
const DEFAULT_SETTINGS = {
  depart: { temp: 22, seatLeft: 2, seatRight: 0, steering: true, frontDefrost: false, rearDefrost: false, batteryHeat: false, rounds: 1 },
  schedules: [], // { id, time: "06:45", days: [1..7], enabled }
  area: "DK1",
  gln: "",
  supplierOre: 0,
  capKwh: 0,
  kw: 11,
  homeLimit: 80,
  smart: { enabled: true, defaultHours: 12 },
  // Push-beskeder: hvad der skal give besked på telefonen
  push: { stuck: true, conn: true, heat: true, plug: true, plugTime: "21:00", plugBelow: 50, start: true, done: true },
};

async function kvGet(env, key, fallback) {
  if (!env.DATA) return fallback;
  try {
    return (await env.DATA.get(key, "json")) ?? fallback;
  } catch {
    return fallback;
  }
}
async function kvPut(env, key, value) {
  if (env.DATA) await env.DATA.put(key, JSON.stringify(value));
}
async function getSettings(env) {
  const s = await kvGet(env, "settings", {});
  return { ...DEFAULT_SETTINGS, ...s, depart: { ...DEFAULT_SETTINGS.depart, ...(s.depart || {}) }, smart: { ...DEFAULT_SETTINGS.smart, ...(s.smart || {}) }, push: { ...DEFAULT_SETTINGS.push, ...(s.push || {}) } };
}
function emptyDb() {
  return { last: null, trip: null, trips: [], session: null, sessions: [], months: {}, fired: {}, prices: null, easee: null, log: [] };
}

// =====================================================================
// Elpriser (elpriser.org) -> liste af timer {t, end, price}
// =====================================================================
async function getPrices(env, settings, db) {
  const mode = /^\d{13}$/.test(settings.gln || "") ? "net_inkl_alt" : "inkl_alt";
  const key = `${settings.area}|${mode}|${settings.gln}`;
  if (db.prices && db.prices.key === key && Date.now() - db.prices.at < 3 * 3600e3) return db.prices.hours;
  const q = new URLSearchParams({ area: settings.area || "DK1", mode });
  if (mode === "net_inkl_alt") q.set("gln", settings.gln);
  let j;
  try {
    const res = await fetch("https://elpriser.org/api/forecast?" + q);
    if (!res.ok) return db.prices?.hours || [];
    j = await res.json();
  } catch {
    return db.prices?.hours || []; // elpriser.org nede: brug de sidst hentede, så resten af kørslen fortsætter
  }
  const add = ((Number(settings.supplierOre) || 0) / 100) * 1.25;
  const hours = [];
  for (const d of j.days || []) {
    const [y, m, dd] = d.date.split("-").map(Number);
    for (const p of d.prices || []) {
      if (p.price == null) continue;
      const t = localToUtc(y, m, dd, p.hour);
      hours.push({ t, end: t + 3600e3, price: Math.round((p.price + add) * 10000) / 10000, fc: d.type === "forecast" });
    }
  }
  db.prices = { key, at: Date.now(), hours };
  return hours;
}
const priceAt = (hours, ms) => hours.find((h) => ms >= h.t && ms < h.end)?.price ?? null;

// =====================================================================
// Smart ladeplan
// =====================================================================
function buildPlan({ now, deadline, needKwh, kw, hours }) {
  const usable = hours.filter((h) => h.end > now && h.t < deadline).map((h) => {
    // Det igangværende kvarter tæller med, hvis vi er i starten af det (planen genberegnes typisk lige efter hel time,
    // og ellers ville laderen holde pause i hver times første kvarter)
    const qNow = Math.floor(now / QUARTER) * QUARTER;
    const start = Math.max(h.t, now - qNow < 5 * 60e3 ? qNow : qNow + QUARTER);
    const end = Math.min(h.end, deadline);
    return { ...h, start, end, len: Math.max(0, end - start) / 3600e3 };
  }).filter((h) => h.len > 0);
  let needH = needKwh / kw;
  const sorted = [...usable].sort((a, b) => a.price - b.price || a.start - b.start);
  const picks = [];
  for (const h of sorted) {
    if (needH <= 0.001) break;
    let use = Math.min(h.len, needH);
    use = Math.max(0.25, Math.ceil(use * 4) / 4); // hele kvarterer, min. et kvarter
    use = Math.min(use, h.len);
    picks.push({ start: h.start, end: h.start + use * 3600e3, price: h.price });
    needH -= use;
  }
  picks.sort((a, b) => a.start - b.start);
  // Ét samlet stræk i stedet for flere små, hvis det højst koster 5 øre/kWh mere i snit
  if (picks.length > 1 && needH <= 0.001) {
    const qs = [];
    for (const h of usable) for (let t = h.start; t + QUARTER <= h.end + 1; t += QUARTER) qs.push({ t, price: h.price });
    qs.sort((a, b) => a.t - b.t);
    const n = Math.round(picks.reduce((a, p) => a + (p.end - p.start), 0) / QUARTER);
    const greedy = picks.reduce((a, p) => a + ((p.end - p.start) / 3600e3) * p.price, 0);
    let best = null;
    for (let i = 0; i + n <= qs.length; i++) {
      if (qs[i + n - 1].t - qs[i].t !== (n - 1) * QUARTER) continue; // skal være sammenhængende
      let c = 0;
      for (let j = i; j < i + n; j++) c += qs[j].price / 4;
      if (!best || c < best.c - 1e-9) best = { i, c };
    }
    const kwhTot = (n / 4) * kw;
    if (best && best.c - greedy <= (0.05 * kwhTot) / kw + 1e-9) {
      picks.length = 0;
      for (let j = best.i; j < best.i + n; j++) picks.push({ start: qs[j].t, end: qs[j].t + QUARTER, price: qs[j].price });
    }
  }
  const slots = [];
  for (const p of picks) {
    const last = slots[slots.length - 1];
    const kwh = ((p.end - p.start) / 3600e3) * kw;
    if (last && last.end === p.start) {
      last.end = p.end;
      last.kwh += kwh;
      last.cost += kwh * p.price;
    } else slots.push({ start: p.start, end: p.end, kwh, cost: kwh * p.price });
  }
  const avg = usable.length ? usable.reduce((a, b) => a + b.price, 0) / usable.length : null;
  // Til sammenligning: samme antal kvarterer, men fra nu af uden pauser
  let left = slots.reduce((a, x) => a + (x.end - x.start), 0) / 3600e3, nowCost = 0;
  for (const h of [...usable].sort((a, b) => a.start - b.start)) {
    const u = Math.min(h.len, left);
    if (u <= 0) break;
    nowCost += u * kw * h.price;
    left -= u;
  }
  return { slots, nowCost, short: needH > 0.01, estCost: slots.reduce((a, s) => a + s.cost, 0), avgPrice: avg };
}

// Laderen bruger mere strøm, end batteriet får (tab i lader, kabel og bil). Forholdet læres af de seneste opladninger.
function chargeFactor(db, cap) {
  const rs = (db.sessions || []).filter((x) => x.type !== "ude" && x.socStart != null && x.socEnd != null && x.socEnd - x.socStart >= 15 && x.kwh > 0)
    .slice(0, 5).map((x) => x.kwh / (((x.socEnd - x.socStart) / 100) * cap)).filter((v) => v > 0.8 && v < 1.6).sort((a, b) => a - b);
  const mid = rs.length ? (rs[Math.floor((rs.length - 1) / 2)] + rs[Math.ceil((rs.length - 1) / 2)]) / 2 : 1.12;
  return Math.round(Math.min(1.35, Math.max(1, mid)) * 1000) / 1000;
}

async function recomputePlan(env, plan, settings, db, status) {
  if (!plan || plan.mode !== "smart") return plan;
  const hours = await getPrices(env, settings, db);
  const soc = status?.soc ?? plan.soc;
  const ov = await kvGet(env, "limitOverride", null);
  const ovValid = ov && Date.now() - ov.at < 24 * 3600e3 && !(status?.statusTime && status.statusTime > ov.at + 60e3);
  const target = (ovValid ? ov.pct : null) || status?.targetSoc || Number(settings.homeLimit) || 80;
  const cap = Number(settings.capKwh) || 0;
  // Brug laderens målte effekt, hvis den er lavere end indstillingen (fx 10,2 kW i stedet for 11)
  const kw = Math.min(Number(settings.kw) || 11, db.kwMeasured > 3 ? db.kwMeasured : Infinity);
  const now = Date.now();
  if (!cap || soc == null || !hours.length) {
    return { ...plan, slots: [], note: !cap ? "Mangler batteristørrelse i indstillinger" : "Mangler batteri-% eller elpriser", soc, target };
  }
  const factor = chargeFactor(db, cap);
  const needKwh = Math.max(0, ((target - soc) / 100) * cap * factor);
  const built = buildPlan({ now, deadline: plan.deadline, needKwh, kw, hours });
  return { ...plan, ...built, soc, target, needKwh, computedAt: now, note: null };
}

// =====================================================================
// Easee
// =====================================================================
const OPMODE = { 0: "offline", 1: "frakoblet", 2: "venter på start", 3: "lader", 4: "færdig", 5: "fejl", 6: "klar (pause)", 7: "venter på godkendelse", 8: "afslutter" };
const CONNECTED = [2, 3, 4, 6, 7];
const UNSURE = [0, 5, 8]; // offline, fejl, afslutter: siger ikke noget om stikket, så behold det sidst kendte

async function easeeAuth(env, db) {
  if (!env.EASEE_USER || !env.EASEE_PASS) return null;
  const tok = db.easeeToken;
  if (tok && tok.expires > Date.now() + 60e3) return tok;
  let res;
  if (tok?.refreshToken) {
    res = await fetch(`${EASEE}/api/accounts/refresh_token`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ accessToken: tok.accessToken, refreshToken: tok.refreshToken }),
    });
  }
  if (!res || !res.ok) {
    res = await fetch(`${EASEE}/api/accounts/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ userName: env.EASEE_USER, password: env.EASEE_PASS }),
    });
  }
  if (!res.ok) throw new AppError(`Easee-login fejlede (HTTP ${res.status}). Tjek EASEE_USER og EASEE_PASS.`, 401);
  const j = await res.json();
  db.easeeToken = { accessToken: j.accessToken, refreshToken: j.refreshToken, expires: Date.now() + (Number(j.expiresIn) || 3600) * 1000, chargerId: tok?.chargerId };
  return db.easeeToken;
}

async function easee(env, db, method, path, body) {
  const tok = await easeeAuth(env, db);
  if (!tok) return null;
  const res = await fetch(EASEE + path, {
    method,
    headers: { Authorization: `Bearer ${tok.accessToken}`, Accept: "application/json", ...(body ? { "Content-Type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (res.status === 401) {
    db.easeeToken = null;
    throw new AppError("Easee afviste adgangen", 401);
  }
  if (!res.ok) throw new AppError(`Easee svarede ${res.status} på ${path}`, 502);
  const text = await res.text();
  return text ? JSON.parse(text) : {};
}

async function easeeState(env, db) {
  if (!env.EASEE_USER) return null;
  await easeeAuth(env, db);
  if (!db.easeeToken.chargerId) {
    const chargers = await easee(env, db, "GET", "/api/chargers");
    if (!chargers?.length) throw new AppError("Fandt ingen Easee-lader på kontoen", 404);
    db.easeeToken.chargerId = chargers[0].id;
    db.easeeName = chargers[0].name;
  }
  const id = db.easeeToken.chargerId;
  // Easee har udfaset /api/chargers/{id}/state for nogle ladere; brug observations-API'et først
  let st = null;
  try {
    const o = await easee(env, db, "GET", `/state/${id}/observations?ids=109,119,120,121,124`);
    const v = Object.fromEntries((o?.observations || []).map((x) => [x.id, x.value]));
    if (v[109] !== undefined) {
      st = { chargerOpMode: Number(v[109]), errorCode: v[119] != null ? Number(v[119]) : null, totalPower: Number(v[120] ?? 0), sessionEnergy: Number(v[121] ?? 0), lifetimeEnergy: v[124] != null ? Number(v[124]) : null };
    }
  } catch (e) {
    if (e.status === 401) throw e;
  }
  if (!st) st = await easee(env, db, "GET", `/api/chargers/${id}/state`);
  return {
    id,
    name: db.easeeName || null,
    opMode: st.chargerOpMode,
    opText: OPMODE[st.chargerOpMode] || `ukendt (${st.chargerOpMode})`,
    connected: UNSURE.includes(st.chargerOpMode) ? Boolean(db.easee?.connected) : CONNECTED.includes(st.chargerOpMode),
    powerKw: Math.round((st.totalPower || 0) * 100) / 100,
    sessionKwh: Math.round((st.sessionEnergy || 0) * 100) / 100,
    lifetimeKwh: st.lifetimeEnergy ?? null,
    errorCode: st.errorCode || null,
    at: Date.now(),
  };
}

async function easeeCommand(env, db, cmd) {
  const id = db.easeeToken?.chargerId;
  if (!id) return;
  await easee(env, db, "POST", `/api/chargers/${id}/commands/${cmd}`);
  db.lastEaseeCmd = { cmd, at: Date.now() };
}

// Forbindelse til bilen: noter om bilen svarer på kommandoer, og om MG-login virker
async function noteConn(env, patch, logEntry) {
  if (!env.DATA) return;
  const db = { ...emptyDb(), ...(await kvGet(env, "db", {})) };
  db.conn = { ...(db.conn || {}), ...patch };
  if (logEntry) logCharge(db, logEntry);
  await kvPut(env, "db", db);
}
// Hvilken telefon trykkede (til loggen, så vi kan finde fejl)
const devName = (request) => {
  const ua = request.headers.get("user-agent") || "";
  return /iPhone|iPad/.test(ua) ? "iPhone" : /Android/.test(ua) ? "Android" : /Windows|Macintosh|Linux/.test(ua) ? "computer" : "ukendt";
};
const isNoReply = (e) => e && (e.status === 504 || /svarede ikke|forbindelse/i.test(e.message || ""));

// =====================================================================
// Push-beskeder (Web Push med VAPID), sendt direkte fra Workeren
// =====================================================================
const b64u = (bytes) => btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const unb64u = (str) => {
  let t = String(str).replace(/-/g, "+").replace(/_/g, "/");
  while (t.length % 4) t += "=";
  return Uint8Array.from(atob(t), (c) => c.charCodeAt(0));
};
const concatBytes = (...arrs) => {
  const out = new Uint8Array(arrs.reduce((n, a) => n + a.length, 0));
  let i = 0;
  for (const a of arrs) { out.set(a, i); i += a.length; }
  return out;
};

// VAPID-nøgle laves første gang og gemmes i KV (den private del forlader aldrig Cloudflare)
async function vapidKeys(env) {
  let v = await kvGet(env, "vapid", null);
  if (!v) {
    const kp = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
    v = { jwk: await crypto.subtle.exportKey("jwk", kp.privateKey), pub: b64u(await crypto.subtle.exportKey("raw", kp.publicKey)) };
    await kvPut(env, "vapid", v);
  }
  return v;
}

async function vapidHeader(v, endpoint) {
  const key = await crypto.subtle.importKey("jwk", v.jwk, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  const head = b64u(enc.encode(JSON.stringify({ typ: "JWT", alg: "ES256" })));
  const body = b64u(enc.encode(JSON.stringify({ aud: new URL(endpoint).origin, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: "https://muhre93.github.io/mg-app/" })));
  const sig = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, enc.encode(`${head}.${body}`));
  return `vapid t=${head}.${body}.${b64u(sig)}, k=${v.pub}`;
}

const hkdf = async (salt, ikm, info, bytes) => {
  const k = await crypto.subtle.importKey("raw", ikm, "HKDF", false, ["deriveBits"]);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt, info }, k, bytes * 8));
};

// Krypterer beskeden til én telefon (RFC 8291, aes128gcm)
async function encryptPush(sub, payload) {
  const uaPub = unb64u(sub.keys.p256dh);
  const auth = unb64u(sub.keys.auth);
  const local = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
  const asPub = new Uint8Array(await crypto.subtle.exportKey("raw", local.publicKey));
  const uaKey = await crypto.subtle.importKey("raw", uaPub, { name: "ECDH", namedCurve: "P-256" }, false, []);
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: "ECDH", public: uaKey }, local.privateKey, 256));
  const ikm = await hkdf(auth, shared, concatBytes(enc.encode("WebPush: info\0"), uaPub, asPub), 32);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const cek = await hkdf(salt, ikm, enc.encode("Content-Encoding: aes128gcm\0"), 16);
  const nonce = await hkdf(salt, ikm, enc.encode("Content-Encoding: nonce\0"), 12);
  const aes = await crypto.subtle.importKey("raw", cek, "AES-GCM", false, ["encrypt"]);
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce }, aes, concatBytes(enc.encode(payload), new Uint8Array([2]))));
  const head = new Uint8Array(21);
  head.set(salt, 0);
  new DataView(head.buffer).setUint32(16, 4096);
  head[20] = asPub.length;
  return concatBytes(head, asPub, ct);
}

// Sender til alle tilmeldte telefoner (eller kun én). Fjerner telefoner der er afmeldt.
async function sendPush(env, msg, onlyEndpoint) {
  const subs = await kvGet(env, "push", []);
  const targets = subs.filter((s) => !onlyEndpoint || s.endpoint === onlyEndpoint);
  if (!targets.length) return [];
  const v = await vapidKeys(env);
  const payload = JSON.stringify(msg);
  const gone = [];
  const results = [];
  for (const s of targets) {
    try {
      const r = await fetch(s.endpoint, {
        method: "POST",
        headers: { TTL: "43200", Urgency: "high", "Content-Encoding": "aes128gcm", "Content-Type": "application/octet-stream", Authorization: await vapidHeader(v, s.endpoint) },
        body: await encryptPush(s, payload),
      });
      results.push({ name: s.name, status: r.status });
      if (r.status === 404 || r.status === 410) gone.push(s.endpoint);
    } catch (e) {
      results.push({ name: s.name, error: e.message });
    }
  }
  if (gone.length) await kvPut(env, "pushGone", { at: Date.now(), names: subs.filter((s) => gone.includes(s.endpoint)).map((s) => s.name) });
  if (gone.length) await kvPut(env, "push", subs.filter((s) => !gone.includes(s.endpoint)));
  return results;
}

// Én besked pr. hændelse (key), og kun hvis typen er slået til i indstillingerne
async function notify(env, db, settings, type, key, title, body) {
  if (!env.DATA || settings?.push?.[type] === false) return;
  const sent = (db.pushed ||= {});
  if (sent[key]) return;
  sent[key] = Date.now();
  for (const k of Object.keys(sent)) if (Date.now() - sent[k] > 7 * 86400e3) delete sent[k];
  try {
    const r = await sendPush(env, { title, body, tag: type, url: "./" });
    logCharge(db, { push: key, n: r.length, res: r.map((x) => x.status || x.error) });
    // Nåede ingen telefon: glem nøglen, så den prøves igen ved næste kørsel
    if (r.length && !r.some((x) => x.status >= 200 && x.status < 300)) delete sent[key];
  } catch (e) {
    console.log("push fejl:", e.message);
  }
}

// Besked når opladningen ikke kommer i gang, laderen fejler, bilen ikke er sat i om aftenen, eller den er færdig
async function chargeAlerts(env, db, settings, plan, es, status, lp, sessBefore) {
  const now = Date.now();
  const prev = db.easee;
  // Bilen lader: så er der forbindelse, og den gamle "svarede ikke"-advarsel er forældet
  if (es.opMode === 3 && db.conn?.noReply) db.conn = { ...db.conn, noReply: null };
  if (es.opMode === 3 && prev && prev.opMode !== 3) {
    const s = status?.soc ?? db.lastGood?.soc;
    const until = plan?.mode === "smart" && plan.deadline ? ` Færdig senest kl. ${new Date(plan.deadline).toLocaleTimeString("da-DK", { timeZone: TZ, hour: "2-digit", minute: "2-digit" }).replace(".", ":")}.` : "";
    // kun én besked pr. gang stikket er sat i (smart opladning kan pause og starte flere gange)
    await notify(env, db, settings, "start", `start:${plan?.connectedAt || lp.date}`, "Opladning startet",
      `Bilen lader med ${String(es.powerKw).replace(".", ",")} kW${s != null ? ` (${Math.round(s)} %)` : ""}.${until}`);
  }
  const soc = status?.soc ?? db.lastGood?.soc ?? null;
  const socTxt = soc != null ? ` (${Math.round(soc)} %)` : "";
  if (es.connected && es.opMode !== 3 && !UNSURE.includes(es.opMode) && db.wantSince && now - db.wantSince > 25 * 60e3) {
    const offline = db.conn?.noReply && db.conn.noReply > db.wantSince;
    await notify(env, db, settings, "stuck", `stuck:${db.wantSince}`, "Bilen lader ikke",
      `Laderen er klar, men bilen tager ikke strøm${socTxt}.` + (offline ? " Bilen svarer heller ikke MG, så den har måske ingen forbindelse." : "") +
      " Gør dette: tryk \u201dStart opladning\u201d i MG-appen. Virker det ikke, så tag kablet ud af bilen og sæt det i igen.");
  }
  if (es.opMode === 5)
    await notify(env, db, settings, "stuck", `easeefejl:${lp.date}`, "Laderen melder fejl",
      "Easee-laderen står i fejl. Tag kablet ud og sæt det i igen. Hjælper det ikke, så genstart laderen i Easee-appen.");
  const p = settings.push || {};
  if (p.plug && p.plugTime && !es.connected && soc != null && soc < (Number(p.plugBelow) || 50)) {
    const [hh, mm] = p.plugTime.split(":").map(Number);
    const at = localToUtc(lp.y, lp.m, lp.d, hh, mm);
    if (now >= at && now - at < 60 * 60e3)
      await notify(env, db, settings, "plug", `plug:${lp.date}`, "Husk at sætte bilen til opladning",
        `Batteriet er på ${Math.round(soc)} %. Sæt kablet i, så lader den i de billigste timer i nat.`);
  }
  const s0 = db.sessions[0];
  if (s0 && s0.start !== sessBefore && s0.type !== "ude") {
    // Easees tæller kommer op til en time bagefter, så læg den målte effekt siden sidste tælling til
    const late = pendingKwh(db, now), price = priceAt(db.prices?.hours || [], s0.end);
    const kwh = (s0.kwh || 0) + late, cost = (s0.cost || 0) + late * (price || 0), ca = late > 0.3 ? "ca. " : "";
    const kr = s0.cost != null ? `${ca}${cost.toFixed(2).replace(".", ",")} kr` : "";
    await notify(env, db, settings, "done", `done:${s0.start}`, "Opladning færdig",
      `${ca}${kwh.toFixed(1).replace(".", ",")} kWh${kr ? " for " + kr : ""}${socTxt}.`);
  }
}

// kWh trukket siden Easees tæller sidst ændrede sig, regnet ud fra den målte effekt
function pendingKwh(db, now) {
  const kl = db.kwLog || [], from = db.lifeAt || now;
  let sum = 0;
  for (let i = 0; i < kl.length; i++) {
    const a = Math.max(from, kl[i][0]), b = i + 1 < kl.length ? kl[i + 1][0] : now;
    if (b > a) sum += (kl[i][1] * (b - a)) / 3600e3;
  }
  return sum;
}

// Lille log over laderens tilstand og kommandoer (3 døgn), så fejl kan findes bagefter
function logCharge(db, e) {
  const now = Date.now();
  (db.clog ||= []).push({ t: now, ...e });
  db.clog = db.clog.filter((x) => now - x.t < 3 * 86400e3).slice(-400);
}

// "Færdig" fra laderen betyder kun, at bilen ikke vil have mere lige nu. Tæt på grænsen (bilens % kan være op til en time gammel) er den fuld;
// langt fra den er noget galt, og så skal der prøves igen.
const nearFull = (status, target) => status?.soc == null || !target || status.soc >= target - 12;

// Får laderen til at følge planen. Returnerer hvad der blev gjort.
async function steerCharger(env, db, plan, es) {
  if (!es || !es.connected || !plan || UNSURE.includes(es.opMode)) return null;
  const now = Date.now();
  let want;
  if (plan.mode === "now") {
    if (plan.done) { db.wantSince = null; return null; }
    want = true;
  } else if (plan.mode === "stop") want = false; // stoppet fra appen: hold laderen på pause
  else if (plan.mode === "off") return null; // Easee bestemmer selv
  else if (plan.mode === "smart") {
    if (plan.done) { db.wantSince = null; return null; }
    // Sikkerhed: er der ikke tid nok tilbage (eller er fristen passeret), så lad bare
    if (plan.short && plan.needKwh > 0.3) want = true;
    else if (!plan.slots?.length) return null; // ingen plan endnu: lad Easee være
    else want = plan.slots.some((s) => now >= s.start - 60e3 && now < s.end);
  }
  if (want === undefined) return null;
  // Undgå at sende samme kommando igen inden for 10 minutter
  const recent = plan.mode !== "stop" && db.lastEaseeCmd && now - db.lastEaseeCmd.at < 10 * 60e3 ? db.lastEaseeCmd.cmd : null;
  if (es.opMode === 3 || !want) db.wantSince = null;
  if (es.opMode === 3) db.pausedByUs = false;
  if (want && es.opMode !== 3) {
    db.wantSince ||= now;
    // Laderen har prøvet i 20+ min uden at bilen tager strøm: bilen sover sikkert. Væk den og bed den selv starte.
    if (now - db.wantSince > 10 * 60e3 && (!db.mgWakeAt || now - db.mgWakeAt > 40 * 60e3)) {
      db.mgWakeAt = now;
      try {
        await withSession(env, () => COMMANDS.charge_start({}, { maxPolls: 4, delayMs: 2000 }));
        logCharge(db, { cmd: "mg_charge_start" });
        return "mg_charge_start";
      } catch (e) {
        logCharge(db, { cmd: "mg_charge_start", error: e.message });
        if (isNoReply(e)) db.conn = { ...(db.conn || {}), noReply: now, noReplyCmd: "start opladning" };
      }
    }
    // Har vi selv sat laderen på pause, skal den genoptages (resume) – Easee ignorerer "start" efter en pause.
    // Virker den ene kommando ikke inden næste kvarter, prøves den anden.
    const last = db.lastEaseeCmd && now - db.lastEaseeCmd.at < 25 * 60e3 ? db.lastEaseeCmd.cmd : null;
    let cmd = db.pausedByUs || es.opMode === 6 ? "resume_charging" : "start_charging";
    if (last === "resume_charging") cmd = "start_charging";
    else if (last === "start_charging") cmd = "resume_charging";
    await easeeCommand(env, db, cmd);
    logCharge(db, { cmd });
    return cmd;
  }
  if (!want && es.opMode === 3) {
    if (recent !== "pause_charging") { await easeeCommand(env, db, "pause_charging"); logCharge(db, { cmd: "pause_charging" }); }
    db.pausedByUs = true;
    return "pause_charging";
  }
  return null;
}

// Starttid for planlagt opvarmning: "klar kl." minus forvarmning, på minuttet
// Med "antal gange" starter den 10 min pr. gang før, så bilen er varm præcis til tiden
const schedLead = (s) => (s.rounds ? Number(s.rounds) * 10 : Number(s.lead) || 0);
function schedTime(s) {
  if (!s.ready) return s.time;
  const [h, m] = s.ready.split(":").map(Number);
  const x = (((h * 60 + m - schedLead(s)) % 1440) + 1440) % 1440;
  return String(Math.floor(x / 60)).padStart(2, "0") + ":" + String(x % 60).padStart(2, "0");
}

// Minut-tjek: læser kun laderen. Er stikket lige sat i, eller lader den uden for planen, køres en fuld tick med det samme.
async function quickCheck(env) {
  const now0 = Date.now();
  const settings = await getSettings(env);
  const db0 = { ...emptyDb(), ...(await kvGet(env, "db", {})) };
  // Planlagt opvarmning på minuttet
  const lp = localParts(now0);
  for (const s of settings.schedules || []) {
    if (!s.enabled || !schedTime(s) || !(s.days || []).includes(lp.wd) || db0.fired[s.id] === lp.date) continue;
    const [hh, mm] = schedTime(s).split(":").map(Number);
    const due = localToUtc(lp.y, lp.m, lp.d, hh, mm);
    if (now0 >= due - 30e3 && now0 - due < 20 * 60e3) return tick(env);
  }
  // 2. omgang opvarmning: bilen slukker selv efter ca. 10 min, så start igen én gang
  const ld = db0.lastDepart;
  if (ld && ld.at && (ld.rounds || 1) >= 2 && !ld.stoppedAt && !ld.repeatedAt && !ld.error && !(ld.by === "app" && ld.results?.length && ld.results.every((x) => x.ok === false)) && now0 - ld.at >= 10 * 60e3 && now0 - ld.at < 14 * 60e3) {
    ld.repeatedAt = now0;
    await kvPut(env, "db", db0); // marker først, så den ikke starter to gange
    let r;
    try { r = await withSession(env, () => runDeparture(env, ld.profile || settings.depart)); }
    catch (e) { r = [{ cmd: "repeat", ok: false, error: e.message }]; }
    const cur = { ...emptyDb(), ...(await kvGet(env, "db", {})) };
    if (cur.lastDepart && cur.lastDepart.at === ld.at) { cur.lastDepart.repeatedAt = now0; cur.lastDepart.results2 = r; await kvPut(env, "db", cur); }
    return;
  }
  if (!env.EASEE_USER) return;
  const db = db0;
  const tokenBefore = JSON.stringify(db.easeeToken || null);
  const es = await easeeState(env, db);
  if (!es) return;
  const prev = db.easee;
  const justConnected = es.connected && (!prev || !prev.connected);
  let offPlan = false;
  // Skal den lade nu, men gør det ikke? Så tag affære med det samme i stedet for at vente på næste kvarter
  if (!justConnected && es.connected && es.opMode !== 3 && es.opMode !== 4 && !UNSURE.includes(es.opMode)) {
    const plan = await kvGet(env, "plan", null);
    const now = Date.now();
    let want = false;
    if (plan?.mode === "now") want = !plan.done;
    else if (plan?.mode === "smart" && !plan.done) {
      if (plan.short && plan.needKwh > 0.3) want = true;
      else if (plan.slots?.length) want = plan.slots.some((x) => now >= x.start - 60e3 && now < x.end);
    }
    if (want) {
      const sinceCmd = db.lastEaseeCmd ? now - db.lastEaseeCmd.at : Infinity;
      const wakeDue = db.wantSince && now - db.wantSince > 10 * 60e3 && (!db.mgWakeAt || now - db.mgWakeAt > 40 * 60e3);
      if (!db.wantSince || wakeDue || sinceCmd > 5 * 60e3) return tick(env);
    }
  }
  if (!justConnected && es.opMode === 3) {
    const plan = await kvGet(env, "plan", null);
    const now = Date.now();
    if (plan?.mode === "stop") offPlan = true;
    else if (plan?.mode === "smart" && !plan.done && !plan.short && plan.slots?.length)
      offPlan = !plan.slots.some((x) => now >= x.start - 60e3 && now < x.end);
    // har vi lige selv sendt en kommando, så giv den tid
    if (db.lastEaseeCmd && now - db.lastEaseeCmd.at < 4 * 60e3) offPlan = false;
  }
  const startedNow = prev && prev.opMode !== es.opMode; // startet, stoppet eller færdig: opdater med det samme
  if (justConnected || offPlan || startedNow) {
    await tick(env);
    return;
  }
  if (JSON.stringify(db.easeeToken || null) !== tokenBefore) {
    // gem kun et fornyet Easee-login (sparer KV-skrivninger)
    const cur = { ...emptyDb(), ...(await kvGet(env, "db", {})) };
    cur.easeeToken = db.easeeToken;
    await kvPut(env, "db", cur);
  }
}

// =====================================================================
// Kvarterskørsel: planlagt klima, turlog, energi og smart opladning
// =====================================================================
// Ture med rigtigt forbrug og pris. Loggen kender kun batteriet før og efter; er der ladet ude undervejs (eller lige imellem to ture,
// uden at hele stigningen blev set), lægges den manglende strøm til. Prisen følger strømmen på batteriet.
function enrichTrips(db, settings, fuel = null) {
  const cap = Number(settings?.capKwh) || 74;
  const trips = [...(db.trips || [])].sort((a, b) => a.end - b.end).map((t) => ({ ...t }));
  const ch = [...(db.sessions || [])].filter((x) => x.kwh > 0).sort((a, b) => a.start - b.start);
  const extra = trips.map(() => 0), kwhOf = (pct) => (pct / 100) * cap;
  for (const c of ch.filter((x) => x.type === "ude")) {
    const i = trips.findIndex((t) => t.end > c.start);
    if (i < 0) continue; // ikke kørt siden
    const next = trips[i], prev = trips[i - 1], energy = c.kwh * DC_LOSS;
    const home = ch.filter((x) => x.type !== "ude" && x.start < c.start && x.start > (prev?.end || 0)).pop();
    const rise = !home && prev?.socEnd != null && next.socStart != null ? Math.max(0, kwhOf(next.socStart - prev.socEnd)) : 0;
    const missing = energy - rise;
    if (next.kwh == null || missing < 1) continue;
    if (rise > 1.5) { // ladet mellem to ture, men stigningen blev kun set delvist
      const km = prev.km + next.km;
      extra[i - 1] += (missing * prev.km) / km; extra[i] += (missing * next.km) / km;
    } else extra[i] += missing;
  }
  // Pris: strømmen ligger i lag på batteriet. Km før en udeladning bruger det, der var på bilen (hjemmestrøm). Efter udeladningen bruges
  // udestrømmen, til den er brugt op. Når der lades hjemme, lægges resten sammen med den nye strøm til én ny pris.
  const factor = chargeFactor(db, cap), first = ch.find((x) => x.cost != null);
  let layers = [], lastPrice = first ? first.cost / first.kwh : null, k = 0;
  const total = () => layers.reduce((a, l) => a + l.kwh, 0);
  const charge = (c) => {
    if (c.cost == null) return;
    const price = c.cost / c.kwh;
    if (c.type === "ude") return void layers.push({ ude: true, kwh: c.kwh * DC_LOSS, price });
    const add = c.kwh / factor, rest = layers.reduce((a, l) => a + l.kwh * l.price, 0), sum = total() + add;
    layers = [{ ude: false, kwh: sum, price: (rest + add * price) / sum }];
  };
  const take = (kwh, use) => {
    while (kwh > 0.001) {
      const l = layers[layers.length - 1], n = l ? Math.min(kwh, l.kwh) : kwh;
      if (l) lastPrice = l.price;
      use.cost += n * (lastPrice || 0);
      use[l?.ude ? "ude" : "home"] += n;
      kwh -= n;
      if (l) { l.kwh -= n; if (l.kwh < 0.001) layers.pop(); }
    }
  };
  trips.forEach((t, i) => {
    if (!i && t.socStart != null && lastPrice != null) layers = [{ ude: false, kwh: kwhOf(t.socStart), price: lastPrice }];
    if (extra[i] && t.kwh != null) {
      t.kwh = Math.round((t.kwh + extra[i]) * 10) / 10;
      t.kwhPer100 = t.km > 1 && t.kwh > 0 ? Math.round((t.kwh / t.km) * 1000) / 10 : null;
    }
    const use = { home: 0, ude: 0, cost: 0 }, from = Math.max(t.start, t.end - Math.max(5 * 60e3, (t.km / 45) * 3600e3));
    let used = 0;
    while (k < ch.length && ch[k].start < t.end) {
      const c = ch[k++];
      if (!i && c.start <= t.start) continue; // er allerede med i batteriet ved første tur
      if (c.type === "ude" && c.start > from && t.kwh > 0) {
        // Ladet undervejs: så stor en del af turen var kørt på det tidspunkt (selve ladningen, ca. 0,6 min pr. kWh, er ikke køretid)
        const share = Math.min(1, (c.start - from) / Math.max(60e3, t.end - from - Math.min(3600e3, c.kwh * 36e3)));
        const before = Math.min(t.kwh, share * t.kwh, used + total());
        if (before > used) { take(before - used, use); used = before; }
      }
      charge(c);
    }
    if (t.kwh != null) take(t.kwh - used, use);
    if (t.kwh > 0 && lastPrice != null) {
      t.cost = Math.round(use.cost * 100) / 100;
      t.price = Math.round((use.cost / t.kwh) * 100) / 100;
      t.udeKm = Math.round((t.km * use.ude) / t.kwh);
      t.homeKm = Math.max(0, Math.round(t.km - t.udeKm));
    }
    // Hold lagene på linje med bilens egen batteri-% (ikke når den blev målt midt i en ladning)
    if (t.socEnd != null && !extra[i]) {
      let diff = kwhOf(t.socEnd) - total();
      if (diff > 0) { if (layers.length) layers[0].kwh += diff; else if (lastPrice != null) layers = [{ ude: false, kwh: diff, price: lastPrice }]; }
      else while (diff < -0.001 && layers.length) { const n = Math.min(-diff, layers[0].kwh); layers[0].kwh -= n; diff += n; if (layers[0].kwh < 0.001) layers.shift(); }
    }
  });
  while (k < ch.length) charge(ch[k++]);
  if (fuel) {
    // Strømmen på bilen lige nu, i den rækkefølge den bliver brugt
    const ts = trips.filter((t) => t.kwh > 0 && t.km > 5), km = ts.reduce((a, t) => a + t.km, 0), kwh = ts.reduce((a, t) => a + t.kwh, 0);
    const per = km > 30 ? Math.min(0.35, Math.max(0.13, kwh / km)) : 0.21;
    fuel.push(...layers.filter((l) => l.kwh > 0.3).reverse().map((l) => ({ ude: l.ude, km: Math.round(l.kwh / per), kwh: Math.round(l.kwh * 10) / 10, price: Math.round(l.price * 100) / 100, krKm: Math.round(l.price * per * 100) / 100 })));
  }
  return trips.reverse();
}

// ---------- Følg opladningen ----------
function sumKw(kl, from, now) {
  let sum = 0;
  for (let i = 0; i < kl.length; i++) {
    const a = Math.max(from, kl[i][0]), b = i + 1 < kl.length ? kl[i + 1][0] : now;
    if (b > a) sum += (kl[i][1] * (b - a)) / 3600e3;
  }
  return sum;
}
const socKnownAt = (db) => Math.max(db.socBase?.at || 0, db.socLive?.at || 0);
// Alt hvad live-skærmen viser. perH = hvor hurtigt tallene stiger, så appen kan tælle videre mellem målingerne.
function liveView(db, plan, settings, live, now) {
  const cap = Number(settings.capKwh) || 74, factor = chargeFactor(db, cap), g = db.lastGood || {}, es = db.easee;
  const r1 = (v, d = 100) => (v == null ? null : Math.round(v * d) / d);
  const car = live?.car && live.car.km === (g.mileageKm ?? null) && live.car.at > socKnownAt(db) ? live.car : null;
  const m = car ? { soc: car.soc, range: car.rangeKm, at: car.at, est: false } : { soc: g.socBefore ?? g.soc ?? null, range: g.rangeBefore ?? g.rangeKm, at: socKnownAt(db), est: Boolean(g.socEst) };
  const target = g.targetSoc || 100, perPct = m.range && m.soc ? m.range / m.soc : null;
  const km = (pct) => (perPct != null && pct != null ? Math.max(0, Math.round(pct * perPct * 10) / 10) : null);
  if (es?.connected) {
    const kl = [...(db.kwLog || []), [now, es.powerKw || 0]], on = es.opMode === 3, kw = on ? es.powerKw || 0 : 0;
    const price = priceAt(db.prices?.hours || [], now), s = db.session;
    const done = es.opMode === 4 || Boolean(plan?.done), last = !s && done && db.sessions.find((x) => !x.type);
    const lastOk = last && last.start >= (db.plugAt || 0) - 3600e3 ? last : null;
    const late = sumKw(kl, Math.max(db.lifeAt || 0, db.plugAt || 0), now);
    let soc = m.soc != null ? Math.min(100, m.soc + (sumKw(kl, Math.max(m.at, db.plugAt || 0), now) / factor / cap) * 100) : null;
    if (on && soc != null && m.soc <= target) soc = Math.min(soc, target);
    const startSoc = s?.socStart ?? lastOk?.socStart ?? m.soc;
    const kwh = (s ? s.kwh : lastOk ? lastOk.kwh : 0) + (lastOk ? 0 : late), cost = (s ? s.cost : lastOk ? lastOk.cost : 0) + (lastOk ? 0 : late * (price || 0));
    const next = (plan?.slots || []).find((x) => x.end > now);
    return { where: "hjemme", state: on ? "lader" : done ? "færdig" : "venter", soc: r1(soc, 10), socAt: m.at || null, socEst: m.est, target, startSoc, start: s?.start ?? lastOk?.start ?? null,
      kw, kwh: r1(kwh), cost: r1(cost), price: r1(price), km: km(soc - startSoc), nextStart: !on && next ? Math.max(next.start, now) : null, mode: plan?.mode || null,
      perH: on ? { soc: r1((kw / factor / cap) * 100), kwh: kw, cost: r1(kw * (price || 0)), km: km((kw / factor / cap) * 100) } : null };
  }
  const out = [live?.out, db.out].filter((x) => x && x.km === g.mileageKm && now - x.at < 6 * 3600e3).sort((a, b) => a.start - b.start)[0] || null;
  const on = Boolean(car?.charging && now - car.at < 10 * 60e3), kw = on ? car.packKw || 0 : 0;
  const soc = m.soc != null ? Math.min(100, m.soc + (on ? ((kw * (now - car.at)) / 3600e3 / cap) * 100 : 0)) : null;
  const ude = db.sessions.find((x) => x.type === "ude"), price = ude?.avg ?? null;
  const gained = out && soc != null ? Math.max(0, soc - out.soc) : null, kwh = gained != null ? ((gained / 100) * cap) / DC_LOSS : null;
  return { where: "ude", state: on ? "lader" : out ? "færdig" : "ingen", soc: r1(soc, 10), socAt: m.at || null, socEst: m.est, target, startSoc: out?.soc ?? null, startEst: out?.est ?? null, start: out?.start ?? null,
    kw, kwh: r1(kwh), cost: price != null && kwh != null ? r1(kwh * price) : null, price, km: km(gained), nextStart: null,
    perH: on && kw ? { soc: r1((kw / cap) * 100), kwh: r1(kw / DC_LOSS), cost: r1((kw / DC_LOSS) * (price || 0)), km: km((kw / cap) * 100) } : null };
}

// Batteriet faldt fra a til b uden nye kilometer: fordel det på de ture (nyeste først), der stod uden forbrug siden sidste opladning
function spreadUse(db, a, b, settings) {
  const since = db.sessions[0]?.end || 0, group = [];
  for (const t of db.trips) {
    if (t.socEnd !== a || (group.length && (t.socStart !== a || t.end < since))) break;
    group.push(t);
    if (t.socStart !== a) break;
  }
  const km = group.reduce((x, t) => x + t.km, 0);
  let soc = a;
  for (const t of group.reverse()) {
    const end = Math.round((soc - ((a - b) * t.km) / km) * 10) / 10;
    Object.assign(t, tripUse(t.km, t.socStart !== a ? t.socStart : soc, t === group[group.length - 1] ? b : end, settings));
    soc = end;
  }
}
// Forbrug på en tur ud fra batteriprocenten
function tripUse(km, soc0, soc1, settings) {
  const used = soc0 != null && soc1 != null ? Math.max(0, soc0 - soc1) : null;
  const cap = Number(settings.capKwh) || 0;
  const kwh = used != null && cap ? Math.round((used / 100) * cap * 10) / 10 : null;
  return { socStart: soc0, socEnd: soc1, usedPct: used != null ? Math.round(used * 10) / 10 : null, kwh,
    kwhPer100: kwh != null && km > 1 && kwh > 0 ? Math.round((kwh / km) * 1000) / 10 : null };
}

async function tick(env, { manual = false } = {}) {
  const now = Date.now();
  const settings = await getSettings(env);
  let db = { ...emptyDb(), ...(await kvGet(env, "db", {})) };
  let plan = await kvGet(env, "plan", null);
  const planBefore = JSON.stringify(plan);
  const report = { at: now, actions: [] };
  const lp = localParts(now);

  // 1) Planlagt "Klar til afgang"
  for (const s of settings.schedules || []) {
    if (!s.enabled || !schedTime(s) || !(s.days || []).includes(lp.wd)) continue;
    const [hh, mm] = schedTime(s).split(":").map(Number);
    const due = localToUtc(lp.y, lp.m, lp.d, hh, mm);
    const firedKey = `${s.id}`;
    if (now >= due - 30e3 && now - due < 20 * 60e3 && db.fired[firedKey] !== lp.date) {
      db.fired[firedKey] = lp.date;
      await kvPut(env, "db", db); // gem først: opvarmningen kan tage et minut, og næste minut-tjek må ikke starte den igen
      try {
        await ensureSession(env);
        const r = await runDeparture(env, settings.depart);
        report.actions.push({ schedule: s.id, results: r });
        db.lastDepart = { at: now, by: "plan", time: schedTime(s), ready: s.ready || s.time, profile: settings.depart, rounds: Number(s.rounds) || Number(settings.depart.rounds) || 1, results: r };
        if (!r.some((x) => x.ok === true))
          await notify(env, db, settings, "heat", `heat:${s.id}:${lp.date}`, "Opvarmningen startede ikke",
            "Bilen svarede ikke på den planlagte opvarmning. Den har måske ingen mobilforbindelse. Start den selv i appen, eller vent til du sidder i bilen.");
      } catch (e) {
        db.lastDepart = { at: now, by: "plan", time: schedTime(s), ready: s.ready || s.time, profile: settings.depart, error: e.message };
        await notify(env, db, settings, "heat", `heat:${s.id}:${lp.date}`, "Opvarmningen startede ikke",
          `${e.message}. Start den selv i appen, eller vent til du sidder i bilen.`);
      }
      // Andre kan have skrevet imens (fx et tryk i appen): behold deres ændringer
      const fresh = await kvGet(env, "db", null);
      if (fresh) db = { ...emptyDb(), ...fresh, fired: db.fired, lastDepart: db.lastDepart, pushed: { ...(fresh.pushed || {}), ...(db.pushed || {}) }, clog: db.clog };
    }
  }

  // 2) Bilstatus fra MG's cache (vækker ikke bilen) -> turlog
  let status = null;
  try {
    status = await withSession(env, async () => summarize(await getCachedStatus()));
    trackSoc(db, status);
    // Målt på live-skærmen siden sidst
    const lv = await kvGet(env, "live", null);
    if (lv?.car && lv.car.km === status.mileageKm && lv.car.at > (db.socLive?.at || 0) && lv.car.at > (db.socBase?.at || 0))
      db.socLive = { soc: lv.car.soc, rangeKm: lv.car.rangeKm, km: lv.car.km, at: lv.car.at };
    if (lv?.out && (!db.out || db.out.km !== lv.out.km || lv.out.at > db.out.at)) db.out = { ...lv.out, n: db.out?.km === lv.out.km ? db.out.n || 0 : 0 };
    status = fixSoc(status, db, settings);
    const outOn = db.out?.on && db.out.km === status.mileageKm && !db.easee?.connected && (db.out.n || 0) < 16;
    // Bilen er parkeret efter en tur, og batteriet er kun et skøn: spørg bilen selv (vækker den kort, højst 4 forsøg pr. tur)
    if (status.trusted && (outOn || (status.socEst && status.socDriven >= 5 && !db.trip && status.mileageKm <= (db.last?.km ?? 0) + 0.05))) {
      const tr = db.socTry?.km === status.mileageKm ? db.socTry : { km: status.mileageKm, n: 0, at: 0 };
      if (outOn || (tr.n < 4 && now - tr.at > 29 * 60e3)) {
        db.socTry = { ...tr, n: tr.n + 1, at: now, error: null };
        try {
          const raw = await callWithEventId("GET", "/vehicle/charging/mgmtData", { params: { vin: session.vinHash } });
          const m = summarize({ chrgMgmtData: raw?.chrgMgmtData });
          db.socTry.got = { soc: m.soc, rangeKm: m.rangeKm };
          if (m.soc != null) db.out = trackOut(db.out, m, status.mileageKm, status.soc, status.socEst, db.easee?.connected, now);
          if (db.out) db.out.n = (db.out.n || 0) + 1; // lader den ude, spørges den igen hvert kvarter, til den er færdig
          if (rememberLive(db, m, status.mileageKm)) {
            const { socEst, socDriven, ...rest } = status;
            status = { ...rest, soc: m.soc, rangeKm: m.rangeKm ?? status.rangeKm };
          }
        } catch (e) { db.socTry.error = e.message; }
        report.actions.push({ batteri: db.socTry });
      }
    }
    if (status.trusted) db.lastGood = { ...status, savedAt: status.statusTime || now };
    else report.mgUntrusted = true;
    if (db.conn?.loginError) db.conn = { ...db.conn, loginError: null };
  } catch (e) {
    report.mgError = e.message;
    if (e.status === 401) {
      db.conn = { ...(db.conn || {}), loginError: now };
      await notify(env, db, settings, "conn", `login:${lp.date}`, "MG afviser login",
        "Workeren kan ikke logge ind hos MG. Er kodeordet ændret? Så skal MG_PASS også rettes i Cloudflare.");
    }
  }
  if (status && status.trusted && status.mileageKm != null) {
    // Skøn må ikke ind i turloggen: ture får deres forbrug, når det målte tal kommer
    const tSoc = status.socEst ? db.last?.soc ?? null : status.soc;
    const snap = { t: now, km: status.mileageKm, soc: tSoc, st: status.statusTime };
    if (status.interiorTemp != null) db.lastInterior = { c: status.interiorTemp, t: status.statusTime || now };
    const last = db.last;
    // Bilen melder tit kilometer før batteri. Falder batteriet uden nye kilometer, hører forbruget til den seneste tur.
    const t0 = db.trips[0];
    if (last && !db.trip && t0 && !db.easee?.connected && last.soc != null && tSoc != null && tSoc < last.soc - 0.05
      && Math.abs(last.km - (t0.km1 ?? last.km)) < 0.05 && t0.socEnd === last.soc && now - t0.end < 72 * 3600e3 && last.soc - tSoc < 90)
      spreadUse(db, last.soc, tSoc, settings);
    if (db.trip && last && status.mileageKm <= last.km + 0.05 && tSoc != null && tSoc < db.trip.soc1) db.trip.soc1 = tSoc;
    if (last && status.mileageKm > last.km + 0.05) {
      // Bilen har kørt siden sidst: start eller forlæng en tur
      if (!db.trip) db.trip = { start: last.st || last.t, km0: last.km, soc0: last.soc };
      db.trip.end = status.statusTime || now;
      db.trip.km1 = status.mileageKm;
      db.trip.soc1 = tSoc;
      db.trip.idle = 0;
    } else if (db.trip) {
      db.trip.idle = (db.trip.idle || 0) + 1;
      if (db.trip.idle >= 2) {
        const km = Math.round((db.trip.km1 - db.trip.km0) * 10) / 10;
        if (km >= 0.3) {
          db.trips.unshift({
            start: db.trip.start, end: db.trip.end, km, km1: db.trip.km1, ...tripUse(km, db.trip.soc0, db.trip.soc1, settings),
          });
          db.trips = db.trips.slice(0, 60);
        }
        db.trip = null;
      }
    }
    db.last = snap;
    db.log.push({ t: now, km: status.mileageKm, soc: status.soc, ...(status.socEst ? { est: 1 } : {}) });
    db.log = db.log.filter((x) => now - x.t < 3 * 86400e3);
  }

  // 3) Easee: energi, pris og smart styring
  let es = null;
  try {
    es = await easeeState(env, db);
  } catch (e) {
    report.easeeError = e.message;
    db.easeeError = { at: now, msg: e.message };
  }
  if (es) {
    db.easeeError = null;
    const hours = await getPrices(env, settings, db).catch(() => db.prices?.hours || []);
    const prev = db.easee;
    // Effekt-log: laderens kW ved hvert tjek. Easee opdaterer energitælleren kun ca. én gang i timen,
    // så energien fordeles bagefter efter, hvornår laderen faktisk trak strøm (ellers lander den en time for sent).
    if (es.connected && es.powerKw != null) {
      const kl = (db.kwLog ||= []);
      kl.push([now, Math.round(es.powerKw * 100) / 100]);
      while (kl.length && now - kl[0][0] > 12 * 3600e3) kl.shift();
      if (kl.length > 120) kl.splice(0, kl.length - 120);
    }
    // Energi siden tælleren sidst ændrede sig, prissat time for time
    if (prev && es.lifetimeKwh != null && prev.lifetimeKwh != null) {
      const deltaAll = Math.max(0, es.lifetimeKwh - prev.lifetimeKwh);
      if (deltaAll > 0.01 && deltaAll < 120) {
        // Vinduet går fra sidste gang tælleren ændrede sig; strømmen fordeles efter den målte effekt i vinduet
        const winStart = db.lifeAt && db.lifeAt <= prev.at && now - db.lifeAt < 12 * 3600e3 ? db.lifeAt : prev.at;
        db.lifeAt = now;
        // Easee opdaterer tælleren op til en time for sent. Kommer der strøm efter at opladningen er gemt,
        // hører den til samme opladning (samme gang stikket var i), og lægges til den i stedet for at blive en ny.
        const segs = splitByPower(db.kwLog || [], winStart, now, deltaAll);
        const s0 = db.sessions.find((x) => !x.type);
        if (!db.session && s0 && segs[0].from - s0.end < 75 * 60e3 && !(db.plugAt > s0.end)) {
          db.sessions.splice(db.sessions.indexOf(s0), 1);
          db.session = { start: s0.start, kwh: s0.kwh, cost: s0.cost, socStart: s0.socStart, unpriced: 0, last: s0.end, endAt: s0.end,
            parts: (s0.parts || []).map((x) => ({ ...x })), kw: s0.kw || [], reopened: true };
          const mk0 = localParts(s0.start).date.slice(0, 7);
          if (db.months[mk0]?.sessions) db.months[mk0].sessions -= 1;
        }
        for (const seg of segs) {
        const delta = seg.kwh;
        const mid = seg.from + (seg.to - seg.from) / 2;
        const price = priceAt(hours, mid);
        if (!db.session) db.session = { start: seg.from, kwh: 0, cost: 0, socStart: status?.soc ?? null, unpriced: 0 };
        db.session.kwh += delta;
        if (price != null) db.session.cost += delta * price;
        else db.session.unpriced += delta;
        db.session.last = now;
        db.session.endAt = Math.max(db.session.endAt || 0, seg.to);
        // time for time (dansk tid), så forløbet kan vises bagefter
        const lp = localParts(mid), hk = localToUtc(lp.y, lp.m, lp.d, lp.h);
        const parts = (db.session.parts ||= []);
        let part = parts.find((x) => x.t === hk);
        if (!part) parts.push((part = { t: hk, kwh: 0, cost: 0 }));
        part.kwh = Math.round((part.kwh + delta) * 1000) / 1000;
        if (price != null) part.cost = Math.round((part.cost + delta * price) * 1000) / 1000;
        const mk = localParts(mid).date.slice(0, 7);
        const mon = (db.months[mk] ||= { kwh: 0, cost: 0, sessions: 0 });
        mon.kwh += delta;
        if (price != null) mon.cost += delta * price;
        // fordel energien på timerne (dansk tid), så Overblik kan vise bilens andel
        await addCarEnergy(env, seg.from, seg.to, delta);
        }
      }
    } else if (!db.lifeAt && es.lifetimeKwh != null) db.lifeAt = now;
    // Højeste effekt i denne opladning (sidst på ladningen falder den, og det må ikke bruges til næste plan)
    if (es.opMode === 3) { const top = Math.max(0, ...(db.kwLog || []).map((x) => x[1])); if (top > 3) db.kwMeasured = top; }
    // Ladeeffekt hvert kvarter (kW), så forløbet kan vises som kurve
    if (db.session && es.connected && status?.soc != null) db.session.socLast = status.soc;
    if (db.session && es.connected && es.powerKw != null) {
      const sm = (db.session.kw ||= []);
      sm.push([now, Math.round(es.powerKw * 100) / 100]);
      if (sm.length > 300) sm.splice(0, sm.length - 300);
    }
    // Bil koblet til: lav en plan
    const justConnected = es.connected && (!prev || !prev.connected);
    if (justConnected) {
      const hoursChoice = settings.smart.defaultHours || 12;
      // Har man valgt i appen, før Workeren opdagede stikket, gælder det valg
      const mine = plan?.chosenBy === "app" && now - plan.connectedAt < (plan.mode === "stop" ? 5 * 60e3 : 12 * 3600e3) ? plan : null;
      plan = mine
        ? { mode: mine.mode, connectedAt: now, chosenBy: "app", ...(mine.mode === "smart" ? { hours: mine.hours, deadline: now + mine.hours * 3600e3 } : {}) }
        : settings.smart.enabled
        ? { mode: "smart", hours: hoursChoice, connectedAt: now, deadline: now + hoursChoice * 3600e3, chosenBy: "standard" }
        : { mode: "off", connectedAt: now };
      db.plugAt = now;
      logCharge(db, { plan: "tilsluttet", mode: plan.mode, ...(plan.hours ? { hours: plan.hours } : {}) });
    }
    if (plan && es.connected && plan.mode === "smart" && !plan.done) {
      const age = plan.computedAt ? now - plan.computedAt : Infinity;
      if (justConnected || age > 55 * 60e3) plan = await recomputePlan(env, plan, settings, db, status);
      if ((es.opMode === 4 && nearFull(status, plan.target)) || (status?.soc != null && plan.target && status.soc >= plan.target)) plan.done = true;
    }
    // "Lad nu" er også færdig, når bilen er fuld – ellers bliver laderen ved med at prøve, og der kommer falsk alarm
    if (plan && es.connected && plan.mode === "now" && !plan.done && es.opMode === 4 && nearFull(status, status?.targetSoc)) plan.done = true;
    // Opladning færdig (bilen fuld, eller ingen strøm i lang tid) eller bil koblet fra: gem opladningen
    const unplugged = !es.connected && prev?.connected;
    // Stikket er taget ud, og MG har ikke meldt et nyt tal: husk det udregnede
    if (unplugged && status?.socBefore != null) db.socLive = { soc: status.soc, rangeKm: status.rangeKm, km: status.mileageKm, at: now };
    var sessBefore = db.sessions[0]?.start;
    if (db.session) {
      const idle = now - (db.session.last || now);
      const finished = es.opMode === 4 || (plan?.done && idle > 20 * 60e3) || idle > 8 * 3600e3;
      if (unplugged || (es.opMode !== 3 && finished)) await closeSession(env, db, status, plan, hours);
    }
    if (unplugged) {
      db.session = null;
      plan = null;
    }
    if (es.connected || prev?.connected) {
      const lastLog = db.clog?.[db.clog.length - 1];
      if (!lastLog || lastLog.op !== es.opMode || Math.abs((lastLog.kw ?? 0) - es.powerKw) > 1 || now - lastLog.t > 55 * 60e3)
        logCharge(db, { op: es.opMode, kw: es.powerKw, soc: status?.soc ?? null });
    }
    try {
      const did = await steerCharger(env, db, plan, es);
      if (did) report.actions.push({ easee: did });
    } catch (e) {
      report.easeeError = e.message;
    }
    if (es.connected && es.opMode !== 3 && db.wantSince && (!db.easeeDiag || now - db.easeeDiag.at > 10 * 60e3)) {
      // Hvorfor giver laderen ikke strøm? Gem Easees egen forklaring, så den kan vises
      const id = db.easeeToken?.chargerId, d = { at: now };
      try { const o = await easee(env, db, "GET", `/state/${id}/observations?ids=31,45,47,48,96,100`); d.obs = Object.fromEntries((o?.observations || []).map((x) => [x.id, x.value])); } catch (e) { d.obsErr = e.message; }
      try { d.settings = await easee(env, db, "GET", `/api/chargers/${id}/settings`); } catch (e) { d.setErr = e.message; }
      try { d.plan = await easee(env, db, "GET", `/api/chargers/${id}/basic_charge_plan`); } catch (e) { d.planErr = e.status || e.message; }
      try { d.state = await easee(env, db, "GET", `/api/chargers/${id}/state`); } catch (e) { d.stateErr = e.message; }
      db.easeeDiag = d;
      // En planlagt opladning i selve Easee-laderen blokerer start/genoptag. Appen styrer selv tiderne, så fjern den.
      if (d.plan?.isEnabled && plan && plan.mode !== "off") {
        try {
          await easee(env, db, "DELETE", `/api/chargers/${id}/basic_charge_plan`);
          logCharge(db, { cmd: "easee_plan_removed", start: d.plan.chargeStartTime });
          const t = d.plan.chargeStartTime ? new Date(d.plan.chargeStartTime).toLocaleTimeString("da-DK", { timeZone: TZ, hour: "2-digit", minute: "2-digit" }).replace(".", ":") : "";
          await notify(env, db, settings, "stuck", `easeeplan:${d.plan.chargeStartTime || now}`, "Easee-planen blev fjernet",
            `Easee-laderen havde sin egen planlagt opladning${t ? " kl. " + t : ""}, som forhindrede bilen i at lade. Den er fjernet, så appen styrer opladningen igen.`);
          db.lastEaseeCmd = null; // prøv start/genoptag igen med det samme
        } catch (e) { d.planDelErr = e.message; }
      }
    }
    await chargeAlerts(env, db, settings, plan, es, status, lp, sessBefore);
    db.easee = es;
  }

  db.lastTick = report;
  await kvPut(env, "db", db);
  if (JSON.stringify(plan) !== planBefore) await kvPut(env, "plan", plan);
  return { report, status, es, plan, db, settings };
}


// =====================================================================
// Bilens energi pr. time (fra Easee), gemt pr. dag: carh:YYYY-MM-DD -> [24 kWh]
// =====================================================================
// Gem den igangværende opladning i historikken (med forløbet time for time)
async function closeSession(env, db, status, plan, hours) {
  const s = db.session;
  db.session = null;
  if (!s || !(s.kwh > 0.2)) return;
  let parts = (s.parts || []).filter((p) => p.kwh > 0.005);
  if (!parts.length) parts = await partsFromCarh(env, s.start, s.last || Date.now(), hours);
  // kroner pr. time skal summe til opladningens pris
  const pc = parts.reduce((a, p) => a + (p.cost || 0), 0);
  if (pc > 0 && s.cost > 0) parts.forEach((p) => (p.cost = (p.cost || 0) * (s.cost / pc)));
  else if (s.cost > 0) parts.forEach((p) => (p.cost = (p.kwh / s.kwh) * s.cost));
  parts = parts.map((p) => ({ t: p.t, kwh: Math.round(p.kwh * 100) / 100, cost: Math.round(p.cost * 100) / 100 }));
  const priced = s.kwh - (s.unpriced || 0);
  db.sessions.unshift({
    start: parts[0]?.t && parts[0].t > s.start ? parts[0].t : s.start, end: s.endAt || s.last || Date.now(),
    kwh: Math.round(s.kwh * 100) / 100, cost: Math.round(s.cost * 100) / 100,
    avg: priced > 0 ? Math.round((s.cost / priced) * 100) / 100 : null,
    socStart: s.socStart, socEnd: s.socLast ?? status?.soc ?? null, mode: plan?.mode || null, hours: plan?.hours || null, parts, kw: s.kw || [],
  });
  db.sessions = db.sessions.slice(0, 120);
  const mk = localParts(s.start).date.slice(0, 7);
  (db.months[mk] ||= { kwh: 0, cost: 0, sessions: 0 }).sessions += 1;
}

// Ældre opladninger uden forløb: brug bilens timeforbrug fra carh:-nøglerne
async function partsFromCarh(env, from, to, hours) {
  const out = [];
  if (!env.DATA) return out;
  const days = new Set();
  for (let t = from; t <= to + 3600e3; t += 3600e3) days.add(localParts(t).date);
  for (const date of days) {
    const arr = await kvGet(env, "carh:" + date, null);
    if (!arr) continue;
    const [y, m, d] = date.split("-").map(Number);
    arr.forEach((kwh, h) => {
      const t = localToUtc(y, m, d, h);
      if (kwh > 0.005 && t + 3600e3 > from && t <= to) {
        const pr = priceAt(hours || [], t + 1800e3);
        out.push({ t, kwh, cost: pr != null ? kwh * pr : 0 });
      }
    });
  }
  return out.sort((a, b) => a.t - b.t);
}

// Fordeler en energimængde over [from, to] efter laderens målte effekt (kW-log).
// Returnerer stykker {from, to, kwh}. Uden brugbare målinger fordeles den jævnt.
function splitByPower(kwLog, from, to, kwh) {
  const pts = kwLog.filter(([t]) => t >= from - 20 * 60e3 && t <= to + 60e3).sort((a, b) => a[0] - b[0]);
  const segs = [];
  // effekten antages at gælde fra én måling til den næste
  for (let i = 0; i < pts.length; i++) {
    const a = Math.max(from, i === 0 ? from : pts[i][0]);
    const b = Math.min(to, i + 1 < pts.length ? pts[i + 1][0] : to);
    if (b > a) segs.push({ from: a, to: b, w: Math.max(0, pts[i][1]) * (b - a) });
  }
  if (pts.length && pts[0][0] > from) segs.unshift({ from, to: Math.min(to, pts[0][0]), w: Math.max(0, pts[0][1]) * (Math.min(to, pts[0][0]) - from) });
  const total = segs.reduce((x, y) => x + y.w, 0);
  if (!(total > 0)) return [{ from, to, kwh }];
  return segs.filter((x) => x.w > 0).map((x) => ({ from: x.from, to: x.to, kwh: (kwh * x.w) / total }));
}

async function addCarEnergy(env, fromMs, toMs, kwh) {
  if (!env.DATA || !(kwh > 0) || toMs <= fromMs) return;
  const perMs = kwh / (toMs - fromMs);
  const byDay = {};
  for (let t = fromMs; t < toMs; ) {
    const p = localParts(t);
    const hourEnd = localToUtc(p.y, p.m, p.d, p.h) + 3600e3;
    const end = Math.min(toMs, hourEnd);
    (byDay[p.date] ||= Array(24).fill(0))[p.h] += (end - t) * perMs;
    t = end;
  }
  for (const [date, arr] of Object.entries(byDay)) {
    const cur = (await kvGet(env, "carh:" + date, null)) || Array(24).fill(0);
    arr.forEach((v, h) => (cur[h] = Math.round((cur[h] + v) * 1000) / 1000));
    await kvPut(env, "carh:" + date, cur);
  }
}

// =====================================================================
// Eloverblik (DataHub): husets forbrug time for time
// =====================================================================
const ELO = "https://api.eloverblik.dk/CustomerApi/api";

async function eloToken(env) {
  const cached = await kvGet(env, "elo:token", null);
  if (cached && Date.now() - cached.at < 12 * 3600e3) return cached.token;
  const res = await fetch(`${ELO}/token`, { headers: { Authorization: `Bearer ${env.ELOVERBLIK_TOKEN}`, Accept: "application/json" } });
  if (res.status === 401 || res.status === 403) throw new AppError("Eloverblik afviste nøglen. Tjek ELOVERBLIK_TOKEN (den kan være udløbet eller slettet).", 401);
  if (res.status === 429) throw new AppError("Eloverblik har for mange forespørgsler lige nu. Prøv igen om lidt.", 429);
  if (!res.ok) throw new AppError(`Eloverblik svarede ${res.status} ved login. Deres service er ofte langsom – prøv igen senere.`, 502);
  const token = (await res.json())?.result;
  if (!token) throw new AppError("Eloverblik gav ingen adgangsnøgle", 502);
  await kvPut(env, "elo:token", { token, at: Date.now() });
  return token;
}

async function eloFetch(env, method, path, body) {
  const token = await eloToken(env);
  const res = await fetch(ELO + path, {
    method,
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", Accept: "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (res.status === 401) {
    await kvPut(env, "elo:token", null);
    throw new AppError("Eloverblik-adgangen udløb. Prøv igen.", 401);
  }
  if (res.status === 429) throw new AppError("Eloverblik har for mange forespørgsler lige nu. Prøv igen om lidt.", 429);
  if (!res.ok) throw new AppError(`Eloverblik svarede ${res.status}. Deres service er ofte langsom – prøv igen senere.`, 502);
  return res.json();
}

async function eloMeteringPoint(env) {
  if (env.ELOVERBLIK_MP) return env.ELOVERBLIK_MP;
  const cached = await kvGet(env, "elo:mp", null);
  if (cached) return cached;
  const j = await eloFetch(env, "GET", "/meteringpoints/meteringpoints?includeAll=false");
  const list = j?.result || [];
  const mp = (list.find((m) => m.typeOfMP === "E17") || list[0])?.meteringPointId;
  if (!mp) throw new AppError("Fandt intet målepunkt på Eloverblik-kontoen", 404);
  await kvPut(env, "elo:mp", mp);
  return mp;
}

const addDays = (date, n) => { const d = new Date(date + "T12:00:00Z"); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };

// Henter timeforbrug for [from, to] (begge inkl.) og gemmer hver dag i KV: elo:YYYY-MM-DD -> [24 kWh]
async function eloHours(env, from, to) {
  const out = {};
  const missing = [];
  for (let d = from; d <= to; d = addDays(d, 1)) {
    const c = await kvGet(env, "elo:" + d, null);
    if (c && c.final) out[d] = c.kwh;
    else missing.push(d);
  }
  if (missing.length) {
    const mp = await eloMeteringPoint(env);
    const a = missing[0], b = addDays(missing[missing.length - 1], 1);
    const j = await eloFetch(env, "POST", `/meterdata/gettimeseries/${a}/${b}/Hour`, { meteringPoints: { meteringPoint: [mp] } });
    const doc = j?.result?.[0]?.MyEnergyData_MarketDocument;
    // Gem et lille udsnit af svaret, så tidsforskydning og huller kan tjekkes
    const dbg = [];
    for (const ts of doc?.TimeSeries || []) {
      for (const period of ts.Period || []) {
        const start = Date.parse(period.timeInterval.start);
        const step = period.resolution === "PT15M" ? 15 * 60e3 : 3600e3;
        if (dbg.length < 4) dbg.push({ interval: period.timeInterval, resolution: period.resolution, n: (period.Point || []).length, first: (period.Point || []).slice(0, 3) });
        for (const pt of period.Point || []) {
          const t = start + (Number(pt.position) - 1) * step;
          const lp = localParts(t);
          if (!missing.includes(lp.date)) continue; // dagen er allerede hentet færdig (eller uden for perioden)
          (out[lp.date] ||= Array(24).fill(null));
          const raw = pt["out_Quantity.quantity"];
          const v = Number(raw);
          // Manglende måling (kvalitet A02 eller ingen værdi): lad timen stå tom, så dagen hentes igen senere
          if (raw == null || raw === "" || isNaN(v) || pt["out_Quantity.quality"] === "A02") continue;
          out[lp.date][lp.h] = (out[lp.date][lp.h] || 0) + v;
        }
      }
    }
    await kvPut(env, "elo:debug", { at: Date.now(), from: a, to: b, periods: dbg });
    const todayLocal = localParts(Date.now()).date;
    for (const d of missing) {
      const arr = out[d];
      if (!arr) continue;
      // Færdig først når alle timer er målt (23 eller 25 ved skift til/fra sommertid)
      const complete = arr.filter((v) => v != null).length >= 23 && !arr.slice(0, 23).some((v) => v == null) && d < todayLocal;
      await kvPut(env, "elo:" + d, { kwh: arr, final: complete });
    }
  }
  return out;
}

// Timepriser (kr/kWh inkl. alt) fra elpriser.org for [from, to], med de tariffer der gjaldt den dag
async function historicPrices(settings, from, to) {
  const net = /^\d{13}$/.test(settings.gln || "");
  const q = new URLSearchParams({ area: settings.area || "DK1", mode: net ? "net_inkl_alt" : "inkl_alt", start: from, end: to, charges: "historical" });
  if (net) q.set("gln", settings.gln);
  const res = await fetch("https://elpriser.org/api/prices?" + q);
  if (!res.ok) return { byDay: {}, net };
  const j = await res.json();
  const add = ((Number(settings.supplierOre) || 0) / 100) * 1.25;
  const byDay = {};
  for (const d of j.days || []) {
    const arr = Array(24).fill(null);
    for (const p of d.prices || []) if (p.price != null) arr[p.hour] = p.price + add;
    byDay[d.date] = arr;
  }
  return { byDay, net };
}

async function usage(env, from, to) {
  if (!env.ELOVERBLIK_TOKEN) throw new AppError("ELOVERBLIK_TOKEN mangler som Secret i Cloudflare", 400);
  if (!env.DATA) throw new AppError("Lageret (KV-binding DATA) mangler i Cloudflare", 400);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to) || from > to) throw new AppError("Ugyldig periode", 400);
  const span = (Date.parse(to) - Date.parse(from)) / 86400e3 + 1;
  if (span > 400) throw new AppError("Vælg højst 400 dage ad gangen", 400);
  const settings = await getSettings(env);
  const [kwhDays, prices] = await Promise.all([eloHours(env, from, to), historicPrices(settings, from, to)]);
  const days = [];
  let latest = null;
  for (let d = from; d <= to; d = addDays(d, 1)) {
    const k = kwhDays[d];
    const pr = prices.byDay[d] || [];
    const car = (await kvGet(env, "carh:" + d, null)) || null;
    if (!k || !k.some((v) => v != null)) { days.push({ date: d, kwh: null }); continue; }
    latest = d;
    const hours = k.map((v, h) => ({ h, kwh: v, price: pr[h] ?? null, cost: v != null && pr[h] != null ? v * pr[h] : null, car: car ? car[h] : null }));
    const kwh = hours.reduce((a, x) => a + (x.kwh || 0), 0);
    const priced = hours.filter((x) => x.cost != null);
    const cost = priced.reduce((a, x) => a + x.cost, 0);
    const pricedKwh = priced.reduce((a, x) => a + x.kwh, 0);
    // Bilens andel time for time (kan aldrig være mere end huset brugte i samme time)
    const carMeasured = car ? car.reduce((a, x) => a + (x || 0), 0) : null;
    const carKwh = car ? hours.reduce((a, x) => a + (x.kwh != null ? Math.min(x.kwh, x.car || 0) : 0), 0) : null;
    const missingHours = hours.filter((x) => x.kwh == null || (x.car && x.kwh != null && x.car > x.kwh + 0.5)).map((x) => x.h);
    days.push({
      date: d, kwh: Math.round(kwh * 1000) / 1000, cost: Math.round(cost * 100) / 100,
      avg: pricedKwh ? Math.round((cost / pricedKwh) * 100) / 100 : null,
      car: carKwh != null ? Math.round(carKwh * 100) / 100 : null,
      carMeasured: carMeasured != null ? Math.round(carMeasured * 100) / 100 : null,
      gapHours: missingHours.length ? missingHours : undefined,
      complete: k.filter((v) => v != null).length >= 23 && !missingHours.length,
      hours: span <= 7 ? hours.map((x) => ({ ...x, kwh: x.kwh != null ? Math.round(x.kwh * 1000) / 1000 : null, cost: x.cost != null ? Math.round(x.cost * 100) / 100 : null })) : undefined,
    });
  }
  const withData = days.filter((d) => d.kwh != null);
  const totals = {
    kwh: Math.round(withData.reduce((a, d) => a + d.kwh, 0) * 100) / 100,
    cost: Math.round(withData.reduce((a, d) => a + (d.cost || 0), 0) * 100) / 100,
    car: withData.some((d) => d.car != null) ? Math.round(withData.reduce((a, d) => a + (d.car || 0), 0) * 100) / 100 : null,
    carMeasured: withData.some((d) => d.carMeasured != null) ? Math.round(withData.reduce((a, d) => a + (d.carMeasured || 0), 0) * 100) / 100 : null,
    gapDays: withData.filter((d) => d.gapHours).map((d) => d.date),
    days: withData.length,
  };
  totals.avg = totals.kwh ? Math.round((totals.cost / totals.kwh) * 100) / 100 : null;
  return { from, to, latest, netTariff: prices.net, totals, days };
}

// Seneste dag Eloverblik har data for (prøver de sidste 5 dage)
async function latestUsageDate(env) {
  const today = localParts(Date.now()).date;
  const r = await usage(env, addDays(today, -5), addDays(today, -1));
  return r.latest;
}

// =====================================================================
// Eloverblik: hent husets forbrug automatisk (så overblikkene har data, uden at appen åbnes)
// Kører fra cron: højst hver 3. time, indtil gårsdagen er komplet. Henter de sidste 10 dage.
// =====================================================================
async function syncEloverblik(env) {
  if (!env.ELOVERBLIK_TOKEN || !env.DATA) return;
  const now = Date.now();
  const today = localParts(now).date;
  const yesterday = addDays(today, -1);
  const y = await kvGet(env, "elo:" + yesterday, null);
  if (y && y.final) return;
  const last = await kvGet(env, "elo:lastSync", null);
  if (last && now - last.at < 3 * 3600e3) return;
  try {
    await eloHours(env, addDays(today, -10), yesterday);
    const y2 = await kvGet(env, "elo:" + yesterday, null);
    await kvPut(env, "elo:lastSync", { at: now, ok: true, yesterdayFinal: Boolean(y2 && y2.final) });
  } catch (e) {
    await kvPut(env, "elo:lastSync", { at: now, ok: false, error: String(e.message || e) });
  }
}

// =====================================================================
// HTTP
// =====================================================================
const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "content-type, x-access-key",
  "Cache-Control": "no-store",
};
const json = (obj, status = 200) =>
  new Response(JSON.stringify(obj), { status, headers: { ...CORS, "Content-Type": "application/json; charset=utf-8" } });

function authorized(request, url, env) {
  const key = request.headers.get("x-access-key") || (request.method === "GET" ? url.searchParams.get("key") : null);
  return Boolean(env.ACCESS_KEY) && key === env.ACCESS_KEY;
}

function publicData(db, plan, settings, env) {
  const fuel = [], trips = enrichTrips(db, settings, fuel).slice(0, 30);
  return {
    fuel,
    features: { storage: Boolean(env.DATA), easee: Boolean(env.EASEE_USER && env.EASEE_PASS), eloverblik: Boolean(env.ELOVERBLIK_TOKEN) },
    settings,
    plan,
    easee: db.easee,
    easeeError: db.easeeError || null,
    session: db.session ? { ...db.session, kwh: Math.round(db.session.kwh * 100) / 100, cost: Math.round(db.session.cost * 100) / 100 } : null,
    sessions: db.sessions.slice(0, 60),
    clog: (db.clog || []).slice(-60),
    months: db.months,
    trips,
    tripOpen: db.trip,
    lastInterior: db.lastInterior || null,
    lastDepart: db.lastDepart || null,
    chargeFactor: chargeFactor(db, Number(settings.capKwh) || 74),
    lastTick: db.lastTick || null,
    conn: db.conn || null,
  };
}

const SETTING_KEYS = ["depart", "schedules", "area", "gln", "supplierOre", "capKwh", "kw", "homeLimit", "smart", "push"];

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method === "OPTIONS") return new Response(null, { headers: CORS });
    if (!authorized(request, url, env)) return json({ ok: false, error: "Forkert eller manglende adgangsnøgle" }, 401);
    if (!env.MG_USER || !env.MG_PASS) return json({ ok: false, error: "MG_USER og MG_PASS mangler som secrets" }, 500);
    const route = url.pathname.replace(/\/+$/, "") || "/";
    const body = request.method === "POST" ? await request.json().catch(() => ({})) : {};

    try {
      if (route === "/api/status" || route === "/") {
        let status = await withSession(env, async () => summarize(await getCachedStatus()));
        const dbS = { ...emptyDb(), ...(await kvGet(env, "db", {})) };
        status = fixSoc(status, dbS, await getSettings(env));
        if (status.trusted) await rememberGood(env, status);
        else status = withLastGood(status, dbS.lastGood);
        return json({ ok: true, source: "cache", status });
      }

      if (route === "/api/refresh" && request.method === "POST") {
        const status = await withSession(env, async () => {
          const st = await callWithEventId("GET", "/vehicle/status", { params: { vin: session.vinHash, vehStatusReqType: "2" } });
          const mgmt = await callWithEventId("GET", "/vehicle/charging/mgmtData", { params: { vin: session.vinHash } }).catch(() => null);
          return summarize({ ...st, chrgMgmtData: mgmt?.chrgMgmtData });
        });
        let liveStatus = status;
        if (status.soc != null && env.DATA) {
          const db = { ...emptyDb(), ...(await kvGet(env, "db", {})) };
          if (rememberLive(db, status, status.mileageKm ?? db.lastGood?.mileageKm)) {
            if (db.lastGood) db.lastGood = { ...db.lastGood, soc: status.soc, rangeKm: status.rangeKm ?? db.lastGood.rangeKm, socEst: undefined, socDriven: undefined };
            await kvPut(env, "db", db);
          } else liveStatus = fixSoc(status, db, await getSettings(env));
        }
        if (status.trusted) await rememberGood(env, liveStatus);
        else liveStatus = withLastGood(liveStatus, (await kvGet(env, "db", {})).lastGood);
        if (status.interiorTemp != null && env.DATA) {
          const db = { ...emptyDb(), ...(await kvGet(env, "db", {})) };
          db.lastInterior = { c: status.interiorTemp, t: status.statusTime || Date.now() };
          await kvPut(env, "db", db);
        }
        return json({ ok: true, source: "live", status: liveStatus });
      }

      if (route === "/api/push/key") return json({ ok: true, key: (await vapidKeys(env)).pub });
      if (route === "/api/push/subscribe" && request.method === "POST") {
        const sub = body.sub;
        if (!sub?.endpoint || !sub?.keys?.p256dh || !sub?.keys?.auth) return json({ ok: false, error: "Ugyldig tilmelding" }, 400);
        const subs = (await kvGet(env, "push", [])).filter((s) => s.endpoint !== sub.endpoint);
        subs.push({ endpoint: sub.endpoint, keys: { p256dh: sub.keys.p256dh, auth: sub.keys.auth }, name: String(body.name || "Telefon").slice(0, 40), at: Date.now() });
        await kvPut(env, "push", subs.slice(-10));
        return json({ ok: true, devices: subs.length });
      }
      if (route === "/api/push/unsubscribe" && request.method === "POST") {
        const subs = (await kvGet(env, "push", [])).filter((s) => s.endpoint !== body.endpoint);
        await kvPut(env, "push", subs);
        return json({ ok: true, devices: subs.length });
      }
      if (route === "/api/push/test" && request.method === "POST") {
        const results = await sendPush(env, { title: "Test fra MG-appen", body: "Push-beskeder virker på denne telefon.", tag: "test", url: "./" }, body.endpoint);
        return json({ ok: results.some((r) => r.status >= 200 && r.status < 300), results });
      }

      if (route === "/api/command" && request.method === "POST") {
        const fn = COMMANDS[body.cmd];
        if (!fn) return json({ ok: false, error: `Ukendt kommando: ${body.cmd}` }, 400);
        let result;
        const entry = { app: body.cmd, by: devName(request), ...(body.percent != null ? { pct: Number(body.percent) } : {}) };
        try { result = await withSession(env, () => fn(body, {})); }
        catch (e) {
          const err = { ...entry, error: e.message };
          if (isNoReply(e)) await noteConn(env, { noReply: Date.now(), noReplyCmd: body.cmd }, err);
          else if (e.status === 401) await noteConn(env, { loginError: Date.now() }, err);
          else await noteConn(env, {}, err);
          throw e;
        }
        await noteConn(env, { okAt: Date.now(), loginError: null }, entry);
        if (result?.failureType) return json({ ok: false, error: `Bilen afviste kommandoen (fejltype ${result.failureType})` }, 502);
        if (body.cmd === "charge_limit" && env.DATA) await kvPut(env, "limitOverride", { pct: Number(body.percent), at: Date.now() });
        return json({ ok: true, cmd: body.cmd });
      }

      if (route === "/api/depart" && request.method === "POST") {
        const settings = await getSettings(env);
        let db = { ...emptyDb(), ...(await kvGet(env, "db", {})) };
        const stopping = body.stop === true;
        const profile = stopping ? { ...settings.depart, ...(db.lastDepart?.profile || {}), ...(body.profile || {}) } : { ...settings.depart, ...(body.profile || {}) };
        const results = await withSession(env, () => (stopping ? stopDeparture(env, profile) : runDeparture(env, profile)));
        if (env.DATA) {
          db = { ...emptyDb(), ...(await kvGet(env, "db", {})) }; // opvarmningen tog tid: byg videre på det nyeste
          db.lastDepart = stopping ? { ...(db.lastDepart || {}), stoppedAt: Date.now() } : { at: Date.now(), by: "app", profile, rounds: Number(profile.rounds) || 1, results };
          logCharge(db, { app: stopping ? "opvarmning stop" : "opvarmning", ...(stopping ? {} : { rounds: Number(profile.rounds) || 1 }), by: devName(request), ok: results.filter((r) => r.ok === true).length + "/" + results.length });
          await kvPut(env, "db", db);
        }
        const failed = results.filter((r) => r.ok === false);
        if (env.DATA) {
          const nores = results.filter((r) => r.ok === null).length, okn = results.filter((r) => r.ok === true).length;
          if (results.some((r) => /MG afviste login/.test(r.error || ""))) await noteConn(env, { loginError: Date.now() });
          else if (okn) await noteConn(env, { okAt: Date.now(), loginError: null });
          else if (nores) await noteConn(env, { noReply: Date.now(), noReplyCmd: "opvarmning" });
        }
        return json({ ok: failed.length < results.length, results });
      }

      if (route === "/api/manual-charge" && request.method === "POST") {
        if (!env.DATA) return json({ ok: false, error: "Lageret (KV-binding DATA) er ikke sat op i Cloudflare endnu" }, 400);
        const db = { ...emptyDb(), ...(await kvGet(env, "db", {})) };
        const addMonth = (at, kwh, cost, n) => {
          const mk = localParts(at).date.slice(0, 7);
          const m = (db.months[mk] ||= { kwh: 0, cost: 0, sessions: 0 });
          m.kwh += kwh; m.cost += cost; m.sessions += n;
        };
        if (body.delete) {
          const i = db.sessions.findIndex((x) => x.id === body.delete && x.type === "ude");
          if (i < 0) return json({ ok: false, error: "Fandt ikke ladningen" }, 404);
          const x = db.sessions[i];
          addMonth(x.start, -x.kwh, -x.cost, -1);
          db.sessions.splice(i, 1);
        } else {
          const kwh = Number(String(body.kwh).replace(",", "."));
          const cost = Number(String(body.cost).replace(",", "."));
          if (!(kwh > 0 && kwh < 200) || !(cost >= 0 && cost < 5000)) return json({ ok: false, error: "Skriv kWh og pris i kroner" }, 400);
          const at = Number(body.at) > 0 ? Number(body.at) : Date.now();
          const x = { id: "u" + at.toString(36), type: "ude", start: at, end: at, kwh: Math.round(kwh * 100) / 100, cost: Math.round(cost * 100) / 100, avg: Math.round((cost / kwh) * 100) / 100, note: String(body.note || "").slice(0, 40) };
          db.sessions.push(x);
          db.sessions.sort((a, b) => b.start - a.start);
          addMonth(at, x.kwh, x.cost, 1);
        }
        await kvPut(env, "db", db);
        return json({ ok: true, sessions: db.sessions.slice(0, 40), months: db.months });
      }

      // Live-skærmen: laderen spørges hver gang, bilen kun med car=1
      if (route === "/api/live") {
        const db = { ...emptyDb(), ...(await kvGet(env, "db", {})) }, settings = await getSettings(env), plan = await kvGet(env, "plan", null);
        let live = await kvGet(env, "live", null), carError = null;
        if (env.EASEE_USER) try { db.easee = await easeeState(env, db); } catch (e) { db.easeeError = { at: Date.now(), msg: e.message }; }
        if (url.searchParams.get("car") === "1") {
          try {
            const raw = await withSession(env, () => callWithEventId("GET", "/vehicle/charging/mgmtData", { params: { vin: session.vinHash } }));
            const m = summarize({ chrgMgmtData: raw?.chrgMgmtData }), now = Date.now(), km = db.lastGood?.mileageKm ?? null;
            if (m.soc != null && !(m.soc === db.socBase?.v && km - (db.socBase?.km ?? km) >= 5)) {
              const prev = live?.car && live.car.km === km && live.car.at > socKnownAt(db) ? live.car : null;
              const seen = [live?.out, db.out].filter((x) => x && x.km === km).sort((a, b) => a.start - b.start)[0] || null;
              live = { car: { soc: m.soc, rangeKm: m.rangeKm, packKw: m.packKw, charging: m.charging, km, at: now },
                out: trackOut(seen, m, km, prev ? prev.soc : db.lastGood?.soc ?? null, prev ? false : db.lastGood?.socEst, db.easee?.connected, now) };
              await kvPut(env, "live", live);
            } else carError = "Bilen gav ikke et nyt batterital";
          } catch (e) { carError = e.message; }
        }
        return json({ ok: true, live: liveView(db, plan, settings, live, Date.now()), now: Date.now(), carError });
      }

      if (route === "/api/data") {
        const settings = await getSettings(env);
        const db = { ...emptyDb(), ...(await kvGet(env, "db", {})) };
        const plan = await kvGet(env, "plan", null);
        // Frisk Easee-status, når appen spørger (ellers højst 15 min gammel)
        if (url.searchParams.get("live") === "1" && env.EASEE_USER) {
          try {
            db.easee = await easeeState(env, db);
          } catch (e) {
            db.easeeError = { at: Date.now(), msg: e.message };
          }
        }
        return json({ ok: true, ...publicData(db, plan, settings, env) });
      }

      if (route === "/api/settings" && request.method === "POST") {
        if (!env.DATA) return json({ ok: false, error: "Lageret (KV-binding DATA) er ikke sat op i Cloudflare endnu" }, 400);
        const current = await getSettings(env);
        const next = { ...current };
        for (const k of SETTING_KEYS) if (k in body) next[k] = typeof body[k] === "object" && !Array.isArray(body[k]) && body[k] ? { ...current[k], ...body[k] } : body[k];
        await kvPut(env, "settings", next);
        return json({ ok: true, settings: next });
      }

      if (route === "/api/plan" && request.method === "POST") {
        if (!env.DATA) return json({ ok: false, error: "Lageret (KV-binding DATA) er ikke sat op i Cloudflare endnu" }, 400);
        const settings = await getSettings(env);
        const db = { ...emptyDb(), ...(await kvGet(env, "db", {})) };
        let plan;
        const now = Date.now();
        if (body.mode === "now") plan = { mode: "now", connectedAt: now, chosenBy: "app" };
        else if (body.mode === "stop") plan = { mode: "stop", connectedAt: now, chosenBy: "app" };
        else if (body.mode === "off") plan = { mode: "off", connectedAt: now, chosenBy: "app" };
        else {
          const h = [6, 12, 18, 24].includes(Number(body.hours)) ? Number(body.hours) : settings.smart.defaultHours;
          plan = { mode: "smart", hours: h, connectedAt: now, deadline: now + h * 3600e3, chosenBy: "app" };
          let status = null;
          try { status = fixSoc(await withSession(env, async () => summarize(await getCachedStatus())), db, settings); } catch {}
          plan = await recomputePlan(env, plan, settings, db, status);
        }
        let es = null;
        try {
          es = await easeeState(env, db);
          await steerCharger(env, db, plan, es);
          // db.easee gemmes ikke her: kvarterskørslen skal selv se forskellen, ellers mangler der strøm i statistikken
        } catch (e) {
          db.easeeError = { at: now, msg: e.message };
        }
        logCharge(db, { app: "plan", mode: plan.mode, ...(plan.hours ? { hours: plan.hours } : {}), by: devName(request) });
        await kvPut(env, "plan", plan);
        await kvPut(env, "db", db);
        return json({ ok: true, plan, easee: es });
      }

      if (route === "/api/usage") {
        const today = localParts(Date.now()).date;
        let from = url.searchParams.get("from"), to = url.searchParams.get("to");
        const preset = url.searchParams.get("preset");
        if (preset) {
          const latest = (await latestUsageDate(env)) || addDays(today, -1);
          const n = { yesterday: 1, "3d": 3, "7d": 7, "30d": 30 }[preset] || 1;
          to = latest;
          from = addDays(latest, -(n - 1));
        }
        if (to > addDays(today, -1)) to = addDays(today, -1);
        const r = await usage(env, from, to);
        // i dag: kun bilens opladning (Eloverblik har ikke i dag endnu)
        const carToday = await kvGet(env, "carh:" + today, null);
        r.today = { date: today, carKwh: carToday ? Math.round(carToday.reduce((a, x) => a + (x || 0), 0) * 100) / 100 : 0 };
        return json({ ok: true, ...r });
      }

      if (route === "/api/tick" && request.method === "POST") {
        const r = await tick(env, { manual: true });
        return json({ ok: true, report: r.report });
      }

      if (route === "/api/raw") {
        const live = url.searchParams.get("live") === "1";
        const raw = await withSession(env, () =>
          live ? callWithEventId("GET", "/vehicle/status", { params: { vin: session.vinHash, vehStatusReqType: "2" } }) : getCachedStatus()
        );
        if (url.searchParams.get("basic") === "1") return json({ ok: true, live, basicVehicleStatus: raw?.basicVehicleStatus ?? null });
        return json({ ok: true, car: session.car, raw });
      }

      return json({ ok: false, error: "Ukendt adresse" }, 404);
    } catch (e) {
      return json({ ok: false, error: String(e.message || e) }, e.status && e.status >= 400 ? e.status : 502);
    }
  },

  async scheduled(event, env, ctx) {
    if (!env.DATA || !env.MG_USER) return;
    const minute = new Date(event.scheduledTime || Date.now()).getUTCMinutes();
    if (minute % 15 === 0) {
      ctx.waitUntil(tick(env).catch((e) => console.log("tick fejl:", e.message)));
      ctx.waitUntil(syncEloverblik(env).catch((e) => console.log("eloverblik fejl:", e.message)));
    } else {
      // Hvert minut: kig kun på laderen, så smart opladning griber ind lige når stikket sættes i
      ctx.waitUntil(quickCheck(env).catch((e) => console.log("hurtigtjek fejl:", e.message)));
    }
  },
};
