const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const PORT = process.env.PORT || 3000;
const ADMIN_PASS = process.env.ADMIN_PASS || "123456";
const SECRET_SALT = process.env.SECRET_SALT || "MySecretSalt_9988";
const DISCORD_WEBHOOK = process.env.DISCORD_WEBHOOK || "";

const DATA_DIR = path.join(__dirname, "data");
const DB_FILE = path.join(DATA_DIR, "store.json");

function defaultStore() {
  return {
    script_config: {
      code: 'print("Loaded Successfully!")',
      betaCode: 'print("Beta Version!")',
      history: [],
      placeId: "",
      enabled: true,
      maintenance: false,
      brandName: "My Script Hub",
      brandColor: "#38bdf8",
      getKeyUrl: "",
      frozen: false,
      freezeStart: 0,
    },
    raw_loader_code: "",
    keys_list: {},
    logs_list: [],
    usage_stats: { daily: {}, executors: {} },
    bug_reports: [],
    active_poll: { id: "0", question: "", yes: 0, no: 0 },
    broadcast_msg: { id: "0" },
    rce_cmd: { id: "0", target: "", code: "" },
    kick_list: [],
    online_users: {},
    configs: {},
    locks: {},
    ip_fails: {},
    ip_bans: {},
  };
}

function loadStore() {
  try {
    if (!fs.existsSync(DATA_DIR)) {
      fs.mkdirSync(DATA_DIR, { recursive: true });
    }
    if (!fs.existsSync(DB_FILE)) {
      const init = defaultStore();
      fs.writeFileSync(DB_FILE, JSON.stringify(init, null, 2), "utf8");
      return init;
    }
    const raw = fs.readFileSync(DB_FILE, "utf8");
    const parsed = JSON.parse(raw);
    return { ...defaultStore(), ...parsed };
  } catch (err) {
    return defaultStore();
  }
}

function saveStore(store) {
  try {
    if (!fs.existsSync(DATA_DIR)) {
      fs.mkdirSync(DATA_DIR, { recursive: true });
    }
    fs.writeFileSync(DB_FILE, JSON.stringify(store, null, 2), "utf8");
  } catch (err) {
    console.error("Failed to save store:", err.message);
  }
}

let store = loadStore();

function jsonRes(res, obj, status = 200) {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Headers": "Content-Type, Authorization",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  });
  res.end(JSON.stringify(obj));
}

function htmlRes(res, html, status = 200) {
  res.writeHead(status, { "Content-Type": "text/html; charset=utf-8" });
  res.end(html);
}

function textRes(res, text, status = 200) {
  res.writeHead(status, { "Content-Type": "text/plain; charset=utf-8" });
  res.end(text);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let body = "";
    req.on("data", (chunk) => {
      body += chunk.toString("utf8");
      if (body.length > 5 * 1024 * 1024) {
        reject(new Error("Payload too large"));
      }
    });
    req.on("end", () => {
      if (!body.trim()) return resolve({});
      try {
        resolve(JSON.parse(body));
      } catch (e) {
        reject(new Error("Invalid JSON"));
      }
    });
    req.on("error", reject);
  });
}

function randomHex(len) {
  return crypto.randomBytes(Math.ceil(len / 2)).toString("hex").slice(0, len);
}

function makeSig(str) {
  let h = 5381;
  for (let i = 0; i < str.length; i++) {
    h = (h * 33 + str.charCodeAt(i)) % 1000000007;
  }
  return h.toString(16);
}

function xorEncryptToHex(text, key) {
  const bytes = Buffer.from(text, "utf8");
  let hex = "";
  for (let i = 0; i < bytes.length; i++) {
    const x = bytes[i] ^ key.charCodeAt(i % key.length);
    hex += x.toString(16).padStart(2, "0");
  }
  return hex;
}

async function sendDiscord(content) {
  if (!DISCORD_WEBHOOK) return;
  try {
    await fetch(DISCORD_WEBHOOK, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ content }),
    });
  } catch (_) {}
}

function addLog(user, key, status) {
  const logs = store.logs_list || [];
  logs.unshift({
    time: new Date().toLocaleTimeString("ar-SA", { timeZone: "Asia/Riyadh" }),
    user: user || "مجهول",
    key: key ? String(key).slice(0, 9) + ".." : "-",
    status,
  });
  if (logs.length > 30) logs.length = 30;
  store.logs_list = logs;
  saveStore(store);
}

function cleanExpiredBansAndFails() {
  const now = Date.now();
  for (const [ip, exp] of Object.entries(store.ip_bans || {})) {
    if (now > exp) delete store.ip_bans[ip];
  }
  for (const [ip, info] of Object.entries(store.ip_fails || {})) {
    if (now > info.exp) delete store.ip_fails[ip];
  }
}

async function recordFail(ip, user, key, reason) {
  cleanExpiredBansAndFails();
  addLog(user, key, `مرفوض: ${reason}`);
  await sendDiscord(`🚨 **تنبيه حماية**\nالسبب: ${reason}\nاللاعب: \`${user || "مجهول"}\``);

  const cur = store.ip_fails[ip] || { count: 0, exp: Date.now() + 600000 };
  const nextCount = cur.count + 1;
  if (nextCount >= 5) {
    store.ip_bans[ip] = Date.now() + 1800 * 1000;
    delete store.ip_fails[ip];
  } else {
    store.ip_fails[ip] = { count: nextCount, exp: Date.now() + 600000 };
  }
  saveStore(store);
}

async function handleLoader(req, res, ip) {
  try {
    cleanExpiredBansAndFails();
    if (store.ip_bans[ip] && Date.now() < store.ip_bans[ip]) {
      return jsonRes(res, { ok: false, msg: "عنوان الشبكة محظور مؤقتًا" }, 403);
    }

    const body = await readJsonBody(req);
    const { key, hwid, ts, sig, placeId, user, executor } = body;

    if (!key || !hwid || !ts || !sig) {
      return jsonRes(res, { ok: false, msg: "بيانات ناقصة" }, 400);
    }

    const nowSec = Math.floor(Date.now() / 1000);
    if (Math.abs(nowSec - Number(ts)) > 45) {
      await recordFail(ip, user, key, "انتهاء التوقيع الزمني");
      return jsonRes(res, { ok: false, msg: "خطأ في التزامن الزمني" }, 403);
    }

    const expectedSig = makeSig(`${key}:${hwid}:${ts}:${SECRET_SALT}`);
    if (sig !== expectedSig) {
      await recordFail(ip, user, key, "توقيع أمني غير صالح");
      return jsonRes(res, { ok: false, msg: "توقيع أمني غير صالح" }, 403);
    }

    const config = store.script_config || {};
    if (!config.enabled) {
      return jsonRes(res, { ok: false, msg: "السكربت متوقف حاليًا" }, 403);
    }

    const keys = store.keys_list || {};
    const keyObj = keys[key];

    if (config.maintenance && (!keyObj || !keyObj.isBeta)) {
      return jsonRes(res, { ok: false, msg: "السكربت تحت الصيانة حاليًا" }, 403);
    }

    if (config.placeId && String(config.placeId).trim() !== String(placeId)) {
      await recordFail(ip, user, key, `ماب خاطئ (${placeId})`);
      return jsonRes(res, { ok: false, msg: "هذا السكربت غير مخصص لهذا الماب" }, 403);
    }

    if (!keyObj) {
      await recordFail(ip, user, key, "مفتاح غير موجود");
      return jsonRes(res, { ok: false, msg: "المفتاح غير صحيح" }, 403);
    }

    if (keyObj.banned) {
      return jsonRes(res, { ok: false, msg: "هذا المفتاح محظور" }, 403);
    }

    if (!config.frozen && keyObj.expires > 0 && Date.now() > keyObj.expires) {
      return jsonRes(res, { ok: false, msg: "انتهت مدة اشتراك المفتاح" }, 403);
    }

    if (!keyObj.hwid) {
      keyObj.hwid = hwid;
      keyObj.user = user || "Unknown";
      keyObj.hwidChanges = (keyObj.hwidChanges || 0) + 1;
    } else if (keyObj.hwid !== hwid) {
      await recordFail(ip, user, key, "اختلاف بصمة الجهاز HWID");
      return jsonRes(res, { ok: false, msg: "المفتاح مرتبط بجهاز آخر" }, 403);
    }

    const stats = store.usage_stats || { daily: {}, executors: {} };
    const today = new Date().toISOString().slice(0, 10);
    stats.daily[today] = (stats.daily[today] || 0) + 1;
    const execName = executor || "Unknown";
    stats.executors[execName] = (stats.executors[execName] || 0) + 1;
    store.usage_stats = stats;
    saveStore(store);

    const targetCode = keyObj.isBeta && config.betaCode ? config.betaCode : config.code;
    const sk1 = randomHex(16);
    const sk2 = randomHex(16);
    const enc1 = xorEncryptToHex(targetCode, sk1);
    const enc2 = xorEncryptToHex(enc1, sk2);
    const broadcast = store.broadcast_msg || { id: "0" };

    addLog(user, key, `نجاح (${execName})`);
    await sendDiscord(`✅ **تشغيل ناجح**\nاللاعب: \`${user}\`\nالمشغل: \`${execName}\``);

    return jsonRes(res, {
      ok: true,
      sk1,
      sk2,
      payload: enc2,
      broadcast,
      brand: {
        name: config.brandName || "Script Hub",
        color: config.brandColor || "#38bdf8",
        getKeyUrl: config.getKeyUrl || "",
      },
    });
  } catch (e) {
    return jsonRes(res, { ok: false, msg: "خطأ في الطلب" }, 400);
  }
}

function renderResetPortal() {
  return `<!DOCTYPE html>
<html lang="ar" dir="rtl">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>فك ارتباط الجهاز</title>
<style>
  body{font-family:sans-serif;background:#0f172a;color:#fff;padding:20px;text-align:center}
  .box{max-width:400px;margin:50px auto;background:#1e293b;padding:20px;border-radius:12px}
  input,button{width:100%;padding:12px;margin:8px 0;border-radius:8px;border:none;box-sizing:border-box}
  input{background:#0f172a;color:#fff}
  button{background:#0284c7;color:#fff;font-weight:bold;cursor:pointer}
</style>
</head>
<body>
<div class="box">
  <h2>🔄 فك ارتباط HWID الذاتي</h2>
  <p style="font-size:13px;color:#94a3b8">متاح مرة واحدة كل 7 أيام</p>
  <input id="k" placeholder="أدخل مفتاحك هنا...">
  <button onclick="rst()">تصفير الجهاز</button>
  <p id="res"></p>
</div>
<script>
async function rst(){
  const r = await fetch('/reset-portal', {
    method: 'POST',
    headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({key: document.getElementById('k').value.trim()})
  });
  const d = await r.json();
  document.getElementById('res').innerText = d.msg;
}
</script>
</body>
</html>`;
}

function renderDashboard() {
  return `<!DOCTYPE html>
<html lang="ar" dir="rtl">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>لوحة إدارة السكربتات</title>
<style>
  body { font-family: system-ui, sans-serif; background: #0f172a; color: #f8fafc; margin: 0; padding: 12px; }
  .card { background: #1e293b; border-radius: 12px; padding: 14px; margin-bottom: 14px; border: 1px solid #334155; }
  h2, h3 { margin: 0 0 10px 0; color: #38bdf8; font-size: 16px; }
  label { font-size: 12px; color: #94a3b8; display: block; margin-top: 4px; }
  input, textarea, select, button { width: 100%; padding: 10px; margin: 4px 0; border-radius: 8px; border: 1px solid #475569; background: #0f172a; color: #fff; box-sizing: border-box; font-size: 13px; }
  textarea.code { font-family: monospace; color: #4ade80; direction: ltr; }
  button { background: #0284c7; border: none; font-weight: bold; cursor: pointer; }
  button.danger { background: #dc2626; }
  button.warn { background: #d97706; }
  button.green { background: #16a34a; }
  .row { display: flex; gap: 6px; }
  .row > * { flex: 1; }
  .stat-box { background: #0f172a; padding: 10px; border-radius: 8px; text-align: center; border: 1px solid #334155; }
  .key-item { background: #0f172a; padding: 10px; border-radius: 8px; margin-bottom: 8px; font-size: 12px; border-right: 4px solid #38bdf8; }
  .hidden { display: none; }
  code { background: #000; padding: 2px 5px; border-radius: 4px; color: #4ade80; user-select: all; }
  pre { background: #0f172a; padding: 10px; border-radius: 8px; white-space: pre-wrap; word-break: break-word; font-size: 12px; }
</style>
</head>
<body>

<div id="loginBox" class="card">
  <h2>🔐 تسجيل الدخول للإدارة</h2>
  <input type="password" id="passInput" placeholder="أدخل كلمة المرور...">
  <button onclick="login()">دخول</button>
</div>

<div id="panel" class="hidden">
  <div class="card">
    <h3>📊 الإحصائيات المباشرة</h3>
    <div class="row">
      <div class="stat-box"><div>المتصلون الآن</div><strong id="onlineCount">0</strong></div>
      <div class="stat-box"><div>إجمالي المفاتيح</div><strong id="totalKeys">0</strong></div>
      <div class="stat-box"><div>أكثر مشغّل</div><strong id="topExec">-</strong></div>
    </div>
    <div id="dailyChart" style="margin-top:8px;font-size:12px;color:#94a3b8;"></div>
  </div>

  <div class="card">
    <h3>📢 رسالة جماعية وتصويت داخل اللعبة</h3>
    <textarea id="broadcastInput" rows="2" placeholder="نص الرسالة الجماعية..."></textarea>
    <div class="row">
      <select id="bStyle">
        <option value="card">بطاقة وسط الشاشة</option>
        <option value="banner">شريط علوي متحرك</option>
        <option value="blur">شاشة كاملة مع تعتيم</option>
      </select>
      <select id="bLevel">
        <option value="info">🟢 خبر عادي</option>
        <option value="warn">🟡 تنبيه مهم</option>
        <option value="urgent">🔴 تحذير عاجل</option>
      </select>
      <select id="bDuration">
        <option value="8">8 ثوانٍ</option>
        <option value="15">15 ثانية</option>
        <option value="0">ثابتة</option>
      </select>
    </div>
    <div class="row">
      <button class="green" onclick="sendBroadcast(false)">إرسال الرسالة</button>
      <button class="danger" onclick="sendBroadcast(true)">مسح الرسالة</button>
    </div>
    <hr style="border-color:#334155;margin:12px 0;">
    <input type="text" id="pollQuestion" placeholder="سؤال تصويت سريع (نعم / لا)...">
    <div class="row">
      <button onclick="sendPoll(false)">نشر التصويت</button>
      <button class="danger" onclick="sendPoll(true)">إنهاء التصويت</button>
    </div>
    <div id="pollStats" style="font-size:12px;color:#facc15;margin-top:6px;"></div>
  </div>

  <div class="card">
    <h3>⚡ تنفيذ أمر Lua عن بُعد وطرد اللاعبين</h3>
    <input type="text" id="rceTarget" placeholder="اسم اللاعب أو ALL للجميع">
    <textarea id="rceCode" class="code" rows="2" placeholder='game.Players.LocalPlayer.Character.Humanoid.WalkSpeed = 50'></textarea>
    <button class="warn" onclick="sendRCE()">تنفيذ الأمر الآن</button>
    <div class="row">
      <input type="text" id="kickTarget" placeholder="اسم لاعب أو ALL للطرد">
      <button class="danger" onclick="sendKick(false)">طرد</button>
      <button onclick="sendKick(true)">إلغاء الطرد</button>
    </div>
  </div>

  <div class="card">
    <h3>📜 السكربت والإعدادات</h3>
    <label>كود السكربت الرسمي:</label>
    <textarea id="scriptCode" class="code" rows="6"></textarea>
    <label>كود النسخة التجريبية (Beta):</label>
    <textarea id="betaCode" class="code" rows="3"></textarea>
    <label>كود اللودر المشوّش لرابط /raw-loader:</label>
    <textarea id="rawLoader" class="code" rows="3"></textarea>
    <div class="row">
      <input type="text" id="brandName" placeholder="اسم السكربت">
      <input type="text" id="brandColor" placeholder="#38bdf8">
    </div>
    <div class="row">
      <input type="text" id="placeId" placeholder="PlaceId (اختياري)">
      <input type="text" id="getKeyUrl" placeholder="رابط الحصول على المفتاح">
    </div>
    <div class="row">
      <select id="scriptStatus">
        <option value="true">🟢 مفعّل</option>
        <option value="false">🔴 متوقف</option>
      </select>
      <select id="maintStatus">
        <option value="false">تشغيل عادي</option>
        <option value="true">🛠️ صيانة (Beta فقط)</option>
      </select>
      <select id="freezeStatus">
        <option value="false">⏱️ الوقت يعمل</option>
        <option value="true">❄️ تجميد الوقت</option>
      </select>
    </div>
    <div class="row">
      <button class="green" onclick="saveScript()">حفظ التعديلات</button>
      <button class="warn" onclick="restoreHistory()">استرجاع نسخة سابقة</button>
      <button onclick="copyLoadstring()">نسخ Loadstring</button>
    </div>
  </div>

  <div class="card">
    <h3>🔑 توليد وإدارة المفاتيح</h3>
    <div class="row">
      <input type="number" id="keyCount" value="1" min="1" max="50">
      <select id="keyDuration">
        <option value="24">يوم واحد</option>
        <option value="168">أسبوع</option>
        <option value="720">شهر</option>
        <option value="0">دائم</option>
      </select>
      <select id="keyType">
        <option value="false">مفتاح عادي</option>
        <option value="true">مفتاح Beta</option>
      </select>
    </div>
    <input type="text" id="keyNote" placeholder="ملاحظة (اختياري)">
    <button onclick="createKeys()">إنشاء المفاتيح</button>
    <div id="newKeysBox" style="margin:8px 0;"></div>
    <div class="row">
      <button class="warn" onclick="keyAction('', 'reset_all')">تصفير كل HWID</button>
      <button onclick="exportCSV()">تصدير CSV</button>
      <button onclick="exportBackup()">نسخ احتياطي JSON</button>
    </div>
    <div id="keysList" style="margin-top:10px;"></div>
  </div>

  <div class="card">
    <h3>🐞 البلاغات وسجل الحماية</h3>
    <pre id="reportsList"></pre>
    <pre id="logsList"></pre>
  </div>
</div>

<script>
let PASS = "";
let CACHE = {};

async function api(path, method = "GET", body = null) {
  const opts = { method, headers: { "Authorization": PASS, "Content-Type": "application/json" } };
  if (body) opts.body = JSON.stringify(body);
  const res = await fetch(path, opts);
  return res.json();
}

async function login() {
  PASS = document.getElementById("passInput").value.trim();
  const data = await api("/api/data");
  if (!data.ok) return alert(data.msg || "خطأ");
  document.getElementById("loginBox").classList.add("hidden");
  document.getElementById("panel").classList.remove("hidden");
  renderData(data);
}

function renderData(data) {
  CACHE = data;
  document.getElementById("onlineCount").innerText = data.activeCount || 0;
  document.getElementById("totalKeys").innerText = Object.keys(data.keys || {}).length;

  let topEx = "-", maxEx = 0;
  for (const [ex, cnt] of Object.entries((data.stats && data.stats.executors) || {})) {
    if (cnt > maxEx) { maxEx = cnt; topEx = ex; }
  }
  document.getElementById("topExec").innerText = topEx;
  document.getElementById("dailyChart").innerText = "التشغيل اليومي: " + JSON.stringify((data.stats && data.stats.daily) || {});

  const s = data.scriptData || {};
  document.getElementById("scriptCode").value = s.code || "";
  document.getElementById("betaCode").value = s.betaCode || "";
  document.getElementById("rawLoader").value = s.rawLoader || "";
  document.getElementById("brandName").value = s.brandName || "";
  document.getElementById("brandColor").value = s.brandColor || "#38bdf8";
  document.getElementById("placeId").value = s.placeId || "";
  document.getElementById("getKeyUrl").value = s.getKeyUrl || "";
  document.getElementById("scriptStatus").value = String(s.enabled ?? true);
  document.getElementById("maintStatus").value = String(Boolean(s.maintenance));
  document.getElementById("freezeStatus").value = String(Boolean(s.frozen));

  if (data.poll && data.poll.id !== "0") {
    document.getElementById("pollQuestion").value = data.poll.question || "";
    document.getElementById("pollStats").innerText = "النتائج: نعم (" + (data.poll.yes || 0) + ") | لا (" + (data.poll.no || 0) + ")";
  } else {
    document.getElementById("pollStats").innerText = "";
  }

  const kDiv = document.getElementById("keysList");
  kDiv.innerHTML = "";
  for (const [k, info] of Object.entries(data.keys || {})) {
    const exp = info.expires === 0 ? "دائم" : new Date(info.expires).toLocaleDateString("ar-SA");
    kDiv.innerHTML +=
      '<div class="key-item">' +
      '<div><code>' + k + '</code> | ' + (info.user || "-") + ' ' + (info.note ? '(' + info.note + ')' : '') + '</div>' +
      '<div>الانتهاء: ' + exp + ' | تغييرات الجهاز: ' + (info.hwidChanges || 0) + ' | ' + (info.banned ? '🚫 محظور' : '✅ نشط') + '</div>' +
      '<div class="row" style="margin-top:6px;">' +
      '<button class="warn" onclick="keyAction(\'' + k + '\', \'reset\')">فك HWID</button>' +
      '<button onclick="keyAction(\'' + k + '\', \'ban\')">' + (info.banned ? 'فك الحظر' : 'حظر') + '</button>' +
      '<button class="danger" onclick="keyAction(\'' + k + '\', \'delete\')">حذف</button>' +
      '</div></div>';
  }

  document.getElementById("reportsList").innerText = (data.reports || [])
    .map(r => "🐞 [" + r.time + "] " + r.user + ": " + r.msg).join("\n");
  document.getElementById("logsList").innerText = (data.logs || [])
    .map(l => "[" + l.time + "] " + l.user + " -> " + l.status).join("\n");
}

function checkLuaSyntax(code) {
  const opens = (code.match(/\b(function|if|for|while|do)\b/g) || []).length;
  const ends = (code.match(/\bend\b/g) || []).length;
  if (opens !== ends) {
    return confirm("تنبيه: عدد كلمات البداية (" + opens + ") لا يطابق عدد end (" + ends + "). هل تريد الحفظ؟");
  }
  return true;
}

async function saveScript() {
  const code = document.getElementById("scriptCode").value;
  if (!checkLuaSyntax(code)) return;
  const body = {
    code,
    betaCode: document.getElementById("betaCode").value,
    rawLoader: document.getElementById("rawLoader").value,
    brandName: document.getElementById("brandName").value,
    brandColor: document.getElementById("brandColor").value,
    placeId: document.getElementById("placeId").value,
    getKeyUrl: document.getElementById("getKeyUrl").value,
    enabled: document.getElementById("scriptStatus").value === "true",
    maintenance: document.getElementById("maintStatus").value === "true",
    frozen: document.getElementById("freezeStatus").value === "true"
  };
  await api("/api/script", "POST", body);
  alert("تم الحفظ بنجاح!");
}

function restoreHistory() {
  const hist = CACHE.scriptData && CACHE.scriptData.history;
  if (!hist || !hist.length) return alert("لا توجد نسخ سابقة محفوظة");
  document.getElementById("scriptCode").value = hist[0].code;
  alert("تم استرجاع النسخة من: " + hist[0].time + " (اضغط حفظ لتأكيدها)");
}

function copyLoadstring() {
  const cmd = 'loadstring(game:HttpGet("' + location.origin + '/raw-loader"))()';
  if (navigator.clipboard) navigator.clipboard.writeText(cmd);
  alert(cmd);
}

async function sendBroadcast(clear) {
  await api("/api/broadcast", "POST", {
    text: clear ? "" : document.getElementById("broadcastInput").value,
    style: document.getElementById("bStyle").value,
    level: document.getElementById("bLevel").value,
    duration: Number(document.getElementById("bDuration").value),
    sound: true
  });
  alert("تم التحديث!");
}

async function sendPoll(clear) {
  await api("/api/poll", "POST", { question: document.getElementById("pollQuestion").value, clear });
  alert(clear ? "تم إنهاء التصويت" : "تم نشر التصويت!");
}

async function sendRCE() {
  await api("/api/rce", "POST", {
    target: document.getElementById("rceTarget").value.trim(),
    code: document.getElementById("rceCode").value
  });
  alert("تم إرسال الأمر!");
}

async function sendKick(clear) {
  await api("/api/kick", "POST", { target: clear ? "CLEAR" : document.getElementById("kickTarget").value.trim() });
  alert("تم التنفيذ!");
}

async function createKeys() {
  const res = await api("/api/keys/create", "POST", {
    count: Number(document.getElementById("keyCount").value),
    hours: Number(document.getElementById("keyDuration").value),
    isBeta: document.getElementById("keyType").value === "true",
    note: document.getElementById("keyNote").value
  });
  if (res.ok) {
    document.getElementById("newKeysBox").innerHTML = res.created.map(k => "<code>" + k + "</code>").join("<br>");
    renderData(await api("/api/data"));
  }
}

async function keyAction(key, action) {
  await api("/api/keys/action", "POST", { key, action });
  renderData(await api("/api/data"));
}

function exportCSV() {
  let csv = "Key,User,Note,Banned\n";
  for (const [k, v] of Object.entries(CACHE.keys || {})) {
    csv += k + "," + (v.user || "") + "," + (v.note || "") + "," + v.banned + "\n";
  }
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([csv], { type: "text/csv" }));
  a.download = "keys.csv";
  a.click();
}

async function exportBackup() {
  const res = await api("/api/backup", "POST", { mode: "export" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([JSON.stringify(res.backup)], { type: "application/json" }));
  a.download = "backup.json";
  a.click();
}
</script>
</body>
</html>`;
}

const server = http.createServer(async (req, res) => {
  if (req.method === "OPTIONS") {
    res.writeHead(204, {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Headers": "Content-Type, Authorization",
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    });
    return res.end();
  }

  const parsedUrl = new URL(req.url, `http://${req.headers.host || "localhost"}`);
  const pathname = parsedUrl.pathname;
  const ip =
    (req.headers["cf-connecting-ip"] ||
      req.headers["x-forwarded-for"] ||
      req.socket.remoteAddress ||
      "0.0.0.0")
      .toString()
      .split(",")[0]
      .trim();

  if (req.method === "GET" && pathname === "/") {
    return htmlRes(res, renderDashboard());
  }

  if (req.method === "GET" && pathname === "/raw-loader") {
    return textRes(
      res,
      store.raw_loader_code || "-- ضع كود اللودر المشوّش في لوحة التحكم"
    );
  }

  if (pathname === "/reset-portal") {
    if (req.method === "GET") {
      return htmlRes(res, renderResetPortal());
    }
    if (req.method === "POST") {
      try {
        const { key } = await readJsonBody(req);
        const keys = store.keys_list || {};
        const kObj = keys[key];
        if (!kObj) return jsonRes(res, { ok: false, msg: "المفتاح غير موجود" });
        if (kObj.banned) return jsonRes(res, { ok: false, msg: "المفتاح محظور" });
        const weekMs = 7 * 24 * 3600 * 1000;
        if (kObj.lastSelfReset && Date.now() - kObj.lastSelfReset < weekMs) {
          return jsonRes(res, { ok: false, msg: "يمكنك فك الارتباط مرة واحدة فقط كل 7 أيام" });
        }
        kObj.hwid = "";
        kObj.lastSelfReset = Date.now();
        saveStore(store);
        addLog(kObj.user, key, "فك HWID ذاتي");
        return jsonRes(res, { ok: true, msg: "تم فك ارتباط الجهاز بنجاح." });
      } catch (e) {
        return jsonRes(res, { ok: false, msg: "طلب غير صالح" }, 400);
      }
    }
  }

  if (req.method === "POST" && pathname === "/loader") {
    return handleLoader(req, res, ip);
  }

  if (req.method === "POST" && pathname === "/heartbeat") {
    try {
      const { user, key } = await readJsonBody(req);
      store.online_users = store.online_users || {};
      store.online_users[user] = { time: Date.now(), key };
      saveStore(store);

      const broadcast = store.broadcast_msg || { id: "0" };
      const poll = store.active_poll || { id: "0" };
      const rce = store.rce_cmd || { id: "0" };
      const kickList = store.kick_list || [];
      const shouldKick = kickList.includes(user) || kickList.includes("ALL");

      return jsonRes(res, { ok: true, broadcast, poll, rce, kick: shouldKick });
    } catch (e) {
      return jsonRes(res, { ok: false }, 400);
    }
  }

  if (req.method === "POST" && pathname === "/vote") {
    try {
      const { pollId, choice } = await readJsonBody(req);
      const poll = store.active_poll;
      if (poll && poll.id === pollId) {
        if (choice === "yes") poll.yes = (poll.yes || 0) + 1;
        if (choice === "no") poll.no = (poll.no || 0) + 1;
        saveStore(store);
      }
      return jsonRes(res, { ok: true });
    } catch (e) {
      return jsonRes(res, { ok: false }, 400);
    }
  }

  if (req.method === "POST" && pathname === "/report") {
    try {
      const { user, msg } = await readJsonBody(req);
      const reports = store.bug_reports || [];
      reports.unshift({
        time: new Date().toLocaleTimeString("ar-SA", { timeZone: "Asia/Riyadh" }),
        user,
        msg: String(msg).slice(0, 300),
      });
      if (reports.length > 20) reports.length = 20;
      store.bug_reports = reports;
      saveStore(store);
      await sendDiscord(`🐞 **بلاغ خطأ** من \`${user}\`:\n${msg}`);
      return jsonRes(res, { ok: true });
    } catch (e) {
      return jsonRes(res, { ok: false }, 400);
    }
  }

  if (req.method === "POST" && pathname === "/cloud-config") {
    try {
      const { key, action, data } = await readJsonBody(req);
      const keys = store.keys_list || {};
      if (!keys[key]) return jsonRes(res, { ok: false });
      store.configs = store.configs || {};
      if (action === "save") {
        store.configs[key] = data;
        saveStore(store);
        return jsonRes(res, { ok: true });
      }
      return jsonRes(res, { ok: true, data: store.configs[key] || {} });
    } catch (e) {
      return jsonRes(res, { ok: false }, 400);
    }
  }

  if (pathname.startsWith("/api/")) {
    cleanExpiredBansAndFails();
    const lockInfo = store.locks[ip] || { fails: 0, until: 0 };
    if (Date.now() < lockInfo.until) {
      return jsonRes(res, { ok: false, msg: "تم قفل الدخول مؤقتًا لكثرة المحاولات" }, 429);
    }

    const auth = req.headers["authorization"];
    if (auth !== ADMIN_PASS) {
      lockInfo.fails += 1;
      if (lockInfo.fails >= 5) lockInfo.until = Date.now() + 10 * 60 * 1000;
      store.locks[ip] = lockInfo;
      saveStore(store);
      return jsonRes(res, { ok: false, msg: "كلمة المرور غير صحيحة" }, 401);
    }

    if (store.locks[ip]) {
      delete store.locks[ip];
      saveStore(store);
    }

    if (pathname === "/api/data" && req.method === "GET") {
      const scriptData = store.script_config || {};
      const rawLoader = store.raw_loader_code || "";
      const keys = store.keys_list || {};
      const logs = store.logs_list || [];
      const stats = store.usage_stats || { daily: {}, executors: {} };
      const reports = store.bug_reports || [];
      const poll = store.active_poll || { id: "0", question: "", yes: 0, no: 0 };
      const online = store.online_users || {};

      let activeCount = 0;
      const now = Date.now();
      for (const u in online) {
        if (now - online[u].time < 30000) activeCount++;
      }

      return jsonRes(res, {
        ok: true,
        scriptData: { ...scriptData, rawLoader },
        keys,
        logs,
        stats,
        reports,
        poll,
        activeCount,
      });
    }

    if (pathname === "/api/script" && req.method === "POST") {
      try {
        const body = await readJsonBody(req);
        const old = store.script_config || {};
        const history = old.history || [];
        if (old.code && old.code !== body.code) {
          history.unshift({ time: new Date().toLocaleString("ar-SA"), code: old.code });
          if (history.length > 3) history.length = 3;
        }
        if (body.frozen && !old.frozen) {
          body.freezeStart = Date.now();
        } else if (!body.frozen && old.frozen && old.freezeStart) {
          const pausedDuration = Date.now() - old.freezeStart;
          const keys = store.keys_list || {};
          for (const k in keys) {
            if (keys[k].expires > 0) keys[k].expires += pausedDuration;
          }
          store.keys_list = keys;
          body.freezeStart = 0;
        }
        const rawLoader = body.rawLoader || "";
        delete body.rawLoader;
        body.history = history;
        store.script_config = body;
        store.raw_loader_code = rawLoader;
        saveStore(store);
        return jsonRes(res, { ok: true });
      } catch (e) {
        return jsonRes(res, { ok: false, msg: "بيانات غير صالحة" }, 400);
      }
    }

    if (pathname === "/api/broadcast" && req.method === "POST") {
      const body = await readJsonBody(req);
      store.broadcast_msg = { ...body, id: body.text ? String(Date.now()) : "0" };
      saveStore(store);
      return jsonRes(res, { ok: true });
    }

    if (pathname === "/api/poll" && req.method === "POST") {
      const { question, clear } = await readJsonBody(req);
      store.active_poll = clear
        ? { id: "0", question: "", yes: 0, no: 0 }
        : { id: String(Date.now()), question, yes: 0, no: 0 };
      saveStore(store);
      return jsonRes(res, { ok: true });
    }

    if (pathname === "/api/rce" && req.method === "POST") {
      const { target, code } = await readJsonBody(req);
      store.rce_cmd = { id: String(Date.now()), target, code };
      saveStore(store);
      return jsonRes(res, { ok: true });
    }

    if (pathname === "/api/kick" && req.method === "POST") {
      const { target } = await readJsonBody(req);
      if (target === "CLEAR") {
        store.kick_list = [];
      } else {
        store.kick_list = store.kick_list || [];
        store.kick_list.push(target);
      }
      saveStore(store);
      return jsonRes(res, { ok: true });
    }

    if (pathname === "/api/keys/create" && req.method === "POST") {
      const { count, hours, isBeta, note } = await readJsonBody(req);
      const keys = store.keys_list || {};
      const created = [];
      for (let i = 0; i < Math.min(Number(count) || 1, 50); i++) {
        const newKey = (isBeta ? "BETA-" : "KEY-") + randomHex(8).toUpperCase();
        keys[newKey] = {
          hwid: "",
          hwidChanges: 0,
          expires: Number(hours) > 0 ? Date.now() + Number(hours) * 3600 * 1000 : 0,
          banned: false,
          isBeta: Boolean(isBeta),
          note: note || "",
          user: "لم يُستخدم بعد",
        };
        created.push(newKey);
      }
      store.keys_list = keys;
      saveStore(store);
      return jsonRes(res, { ok: true, created });
    }

    if (pathname === "/api/keys/action" && req.method === "POST") {
      const { key, action } = await readJsonBody(req);
      const keys = store.keys_list || {};
      if (action === "reset_all") {
        for (const k in keys) keys[k].hwid = "";
      } else if (keys[key]) {
        if (action === "reset") keys[key].hwid = "";
        if (action === "ban") keys[key].banned = !keys[key].banned;
        if (action === "delete") delete keys[key];
      }
      store.keys_list = keys;
      saveStore(store);
      return jsonRes(res, { ok: true });
    }

    if (pathname === "/api/backup" && req.method === "POST") {
      return jsonRes(res, {
        ok: true,
        backup: {
          keys: store.keys_list || {},
          scriptData: store.script_config || {},
        },
      });
    }
  }

  return textRes(res, "Not Found", 404);
});

server.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`);
});
