// MG-app Worker (v2)
// Taler med MG iSMART (Europa) på vegne af appen. Bygget efter open source-projektet
// SAIC-iSmart-API (saic-python-client-ng). Uofficielt – MG kan ændre deres API.
//
// Secrets i Cloudflare (Settings -> Variables and Secrets, type: Secret):
//   MG_USER    = e-mail på den ekstra iSMART-konto, som bilen er delt med
//   MG_PASS    = adgangskode til den konto
//   ACCESS_KEY = langt kodeord, som appen sender med i headeren "x-access-key"
//
// Endpoints (alle kræver x-access-key, eller ?key= for GET):
//   GET  /api/status   seneste kendte status fra MG (vækker ikke bilen)
//   POST /api/refresh  vækker bilen og henter frisk status (bruges sparsomt)
//   POST /api/command  { "cmd": "...", ... }  fjernstyring, se COMMANDS nederst
//   GET  /api/raw      rå data fra MG til fejlsøgning (indeholder GPS og stelnummer)

const BASE_URI = "https://gateway-mg-eu.soimt.com/api.app/v1/";
const TENANT_ID = "459771";
const REGION = "eu";
const DEVICE_APP_ID = "com.saicmotor.europecar";
const USER_AGENT = "Europe/2.1.0 (iPad; iOS 18.5; Scale/2.00)";

// ---------- kryptografi (som MG-appen) ----------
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

// ---------- MG API ----------
class MgError extends Error {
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
    throw new MgError(`MG svarede ikke med JSON (HTTP ${res.status})`);
  }
  return { status: res.status, eventId: res.headers.get("event-id"), data };
}

function isAuthError(r) {
  const code = r.data?.code;
  return r.status === 401 || r.status === 403 || code === 401 || code === 403;
}

function check(r, what) {
  if (isAuthError(r)) throw new MgError(`${what}: MG afviste login`, 401);
  if (r.data?.code !== 0) throw new MgError(`${what}: ${r.data?.message || "ukendt fejl"} (kode ${r.data?.code})`);
  return r.data.data;
}

// Login-token og bilens VIN genbruges, så længe Workeren er varm
let session = { token: null, expires: 0, vin: null, vinHash: null, car: null };

async function login(env) {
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
  if (!data?.access_token) throw new MgError("Login: ingen adgangsnøgle fra MG", 401);
  session.token = data.access_token;
  session.expires = Date.now() + Math.max(60, (data.expires_in || 3600) - 300) * 1000;
}

async function ensureSession(env) {
  if (!session.token || Date.now() > session.expires) await login(env);
  if (!session.vin) {
    const list = check(await apiCall("GET", "/vehicle/list", { token: session.token }), "Billiste");
    const cars = list?.vinList || [];
    if (!cars.length) throw new MgError("Kontoen har ingen biler. Del bilen med kontoen i iSMART-appen.", 404);
    const car = cars.find((c) => c.isCurrentVehicle) || cars[0];
    session.vin = car.vin;
    session.vinHash = await sha256(car.vin);
    session.car = { model: [car.brandName, car.modelName].filter(Boolean).join(" "), color: car.colorName, series: car.series };
  }
}

// Kører et kald; ved udløbet login logges der ind igen én gang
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
async function callWithEventId(method, path, { params, json, delayMs = 3000, maxMs = 28000 } = {}) {
  const started = Date.now();
  let eventId = "0";
  for (;;) {
    const r = await apiCall(method, path, { params, json, token: session.token, extraHeaders: { "event-id": eventId } });
    if (isAuthError(r)) throw new MgError("MG afviste login", 401);
    const code = r.data?.code;
    if (code === 0 && "data" in r.data) return r.data.data;
    if (code === 0 && method === "POST" && !r.eventId) return null;
    if ([2, 3, 7].includes(code)) throw new MgError(`${r.data?.message || "MG afviste kaldet"} (kode ${code})`);
    if (r.eventId && !("data" in r.data)) eventId = r.eventId;
    else if (code !== 0 && eventId === "0") throw new MgError(`${r.data?.message || "ukendt fejl"} (kode ${code})`);
    if (Date.now() - started > maxMs) throw new MgError("Bilen svarede ikke i tide. Den kan være uden forbindelse.", 504);
    await new Promise((res) => setTimeout(res, delayMs));
  }
}

// ---------- oversæt MG-data til appens format ----------
const div10 = (v) => (v === null || v === undefined || v < 0 ? null : Math.round(v) / 10);
const TARGET_SOC = { 1: 40, 2: 50, 3: 60, 4: 70, 5: 80, 6: 90, 7: 100 };
const TARGET_CODE = { 40: 1, 50: 2, 60: 3, 70: 4, 80: 5, 90: 6, 100: 7 };
const tyre = (v) => (v >= 1 && v <= 255 ? Math.round(v * 4) / 100 : null);
const bin = (v) => (v === undefined || v === null ? null : v !== 0);

function summarize(src) {
  const b = src?.basicVehicleStatus || {};
  const m = src?.chrgMgmtData || {};
  const pos = src?.gpsPosition?.wayPoint?.position;
  const windows = {
    driver: bin(b.driverWindow),
    passenger: bin(b.passengerWindow),
    rearLeft: bin(b.rearLeftWindow),
    rearRight: bin(b.rearRightWindow),
    sunroof: bin(b.sunroofStatus),
  };
  const doors = {
    driver: bin(b.driverDoor),
    passenger: bin(b.passengerDoor),
    rearLeft: bin(b.rearLeftDoor),
    rearRight: bin(b.rearRightDoor),
    boot: bin(b.bootStatus),
    bonnet: bin(b.bonnetStatus),
  };
  return {
    car: session.car,
    statusTime: src?.statusTime ? src.statusTime * 1000 : null,
    online: src?.onlineStatus ?? null,
    soc: div10(m.bmsPackSOCDsp),
    rangeKm: div10(b.fuelRangeElec) ?? (m.imcuVehElecRng || null),
    mileageKm: div10(b.mileage),
    locked: b.lockStatus === undefined ? null : b.lockStatus === 1,
    windows,
    anyWindowOpen: Object.values(windows).some((v) => v === true),
    doors,
    anyDoorOpen: Object.values(doors).some((v) => v === true),
    tyresBar: {
      frontLeft: tyre(b.frontLeftTyrePressure),
      frontRight: tyre(b.frontRightTyrePressure),
      rearLeft: tyre(b.rearLeftTyrePressure),
      rearRight: tyre(b.rearRightTyrePressure),
    },
    interiorTemp: b.interiorTemperature ?? null,
    exteriorTemp: b.exteriorTemperature ?? null,
    climateOn: b.remoteClimateStatus ? b.remoteClimateStatus > 0 : false,
    seatHeat: { left: b.frontLeftSeatHeatLevel ?? null, right: b.frontRightSeatHeatLevel ?? null },
    steeringHeat: b.steeringHeatLevel ? b.steeringHeatLevel > 0 : false,
    battery12v: div10(b.batteryVoltage),
    charging: [1, 3, 10, 12].includes(m.bmsChrgSts),
    chargeStatusCode: m.bmsChrgSts ?? null,
    targetSoc: TARGET_SOC[m.bmsOnBdChrgTrgtSOCDspCmd] ?? null,
    location: pos && pos.latitude ? { lat: pos.latitude / 1e6, lon: pos.longitude / 1e6 } : null,
  };
}

// ---------- fjernkommandoer ----------
const P = (id, bytes) => ({ paramId: id, paramValue: b64(bytes) });
const END = P(255, [0, 0, 0, 0]);
const control = (type, params) => async () =>
  callWithEventId("POST", "/vehicle/control", {
    json: { rvcParams: params, rvcReqType: type, vin: session.vinHash },
    delayMs: 1500,
  });
const chargeControl = (ctrl) => async () =>
  callWithEventId("POST", "/vehicle/charging/control", {
    json: { chrgCtrlReq: ctrl, tboxEleccLckCtrlReq: 0, tboxV2XReq: 0, vin: session.vinHash },
  });

function tempIdx(c) {
  const t = Math.min(28, Math.max(16, Math.round(Number(c) || 22)));
  return 2 + t - 16;
}

const COMMANDS = {
  lock: () => control("1", null)(),
  unlock: () => control("2", [P(4, [0]), P(5, [0]), P(6, [0]), P(7, [3]), END])(),
  tailgate_open: () => control("9", [P(31, [1])])(),
  tailgate_close: () => control("9", [P(31, [2])])(),
  find: () => control("0", [P(1, [1]), P(2, [1]), P(3, [1]), END])(),
  find_stop: () => control("0", [P(1, [0]), P(2, [0]), P(3, [0]), END])(),
  climate_start: (b) => control("6", [P(19, [2]), P(20, [tempIdx(b.temp)]), END])(),
  climate_stop: () => control("6", [P(19, [0]), P(22, [0]), END])(),
  defrost: () => control("6", [P(19, [5]), P(20, [8]), P(22, [1]), END])(),
  seat_heat: (b) => {
    const level = Math.min(3, Math.max(0, Number(b.level) || 0));
    return control("5", [P(b.side === "right" ? 18 : 17, [level]), END])();
  },
  steering_heat: (b) => control("8", [P(24, [b.on ? 1 : 0]), END])(),
  rear_defrost: (b) => control("32", [P(23, [b.on ? 1 : 0]), END])(),
  windows: (b) => {
    const action = { close: 0, vent: 1, open: 2 }[b.action];
    if (action === undefined) throw new MgError("Ukendt vindueshandling", 400);
    return control("3", [P(8, [0]), P(9, [1]), P(10, [1]), P(11, [1]), P(12, [1]), P(13, [action])])();
  },
  charge_start: () => chargeControl(1)(),
  charge_stop: () => chargeControl(2)(),
  charge_limit: (b) => {
    const code = TARGET_CODE[b.percent];
    if (!code) throw new MgError("Ladegrænse skal være 40, 50, 60, 70, 80, 90 eller 100", 400);
    return callWithEventId("POST", "/vehicle/charging/setting", {
      json: { altngChrgCrntReq: 0, onBdChrgTrgtSOCReq: code, tboxV2XSpSOCReq: 0, vin: session.vinHash },
    });
  },
};

// ---------- HTTP ----------
const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "content-type, x-access-key",
  "Cache-Control": "no-store",
};
const json = (obj, status = 200) =>
  new Response(JSON.stringify(obj, null, 2), { status, headers: { ...CORS, "Content-Type": "application/json; charset=utf-8" } });

function authorized(request, url, env) {
  const key = request.headers.get("x-access-key") || (request.method === "GET" ? url.searchParams.get("key") : null);
  return Boolean(env.ACCESS_KEY) && key === env.ACCESS_KEY;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method === "OPTIONS") return new Response(null, { headers: CORS });
    if (!authorized(request, url, env)) return json({ ok: false, error: "Forkert eller manglende adgangsnøgle" }, 401);
    if (!env.MG_USER || !env.MG_PASS) return json({ ok: false, error: "MG_USER og MG_PASS mangler som secrets" }, 500);

    try {
      const route = url.pathname.replace(/\/+$/, "") || "/";

      if (route === "/api/status" || route === "/") {
        const cache = await withSession(env, async () =>
          check(
            await apiCall("GET", "/vehicle/status/cache", {
              params: { vin: session.vinHash, vehStatusReqType: "2" },
              token: session.token,
            }),
            "Status"
          )
        );
        return json({ ok: true, source: "cache", status: summarize(cache) });
      }

      if (route === "/api/refresh" && request.method === "POST") {
        const merged = await withSession(env, async () => {
          const status = await callWithEventId("GET", "/vehicle/status", {
            params: { vin: session.vinHash, vehStatusReqType: "2" },
          });
          const mgmt = await callWithEventId("GET", "/vehicle/charging/mgmtData", { params: { vin: session.vinHash } });
          return { ...status, chrgMgmtData: mgmt?.chrgMgmtData };
        });
        return json({ ok: true, source: "live", status: summarize(merged) });
      }

      if (route === "/api/command" && request.method === "POST") {
        const body = await request.json().catch(() => ({}));
        const fn = COMMANDS[body.cmd];
        if (!fn) return json({ ok: false, error: `Ukendt kommando: ${body.cmd}` }, 400);
        const result = await withSession(env, () => fn(body));
        const failure = result?.failureType;
        if (failure) return json({ ok: false, error: `Bilen afviste kommandoen (fejltype ${failure})` }, 502);
        return json({ ok: true, cmd: body.cmd });
      }

      if (route === "/api/raw") {
        const cache = await withSession(env, async () =>
          check(
            await apiCall("GET", "/vehicle/status/cache", {
              params: { vin: session.vinHash, vehStatusReqType: "2" },
              token: session.token,
            }),
            "Status"
          )
        );
        return json({ ok: true, car: session.car, raw: cache });
      }

      return json({ ok: false, error: "Ukendt adresse" }, 404);
    } catch (e) {
      return json({ ok: false, error: String(e.message || e) }, e.status && e.status >= 400 ? e.status : 502);
    }
  },
};
