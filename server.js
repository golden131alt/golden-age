// ============================================================
// Летопись Королевства — сервер для онлайн-режима
// Node.js, без внешних зависимостей. Запуск:
//   GA_ADMIN_PASS=мойпароль node server.js     (порт 8087)
//   GA_ADMIN_PASS=мойпароль node server.js 9000
//
// API:
//   GET  /api/health         — проверка живости
//   POST /api/sync           — город присылает прогресс
//   GET  /api/leaderboard    — топ-50 городов
//   POST /api/register       — {city, password} → token
//   POST /api/login          — {city, password} → token
//   GET  /api/donate-info    — режим оплаты (online/тест) и пакеты дукатов
//   POST /api/donate-create  — {city, pack} → {url} — создание платежа ЮKassa
//   POST /api/yk-webhook     — уведомления ЮKassa (payment.succeeded) → начисление дукатов
//   POST /api/donate         — {city, pack} — тестовое начисление (только когда ЮKassa не настроена)
//   GET  /api/chat?since=N   — сообщения чата с номера N
//   POST /api/chat           — {city, text, token?}
//   GET  /api/map            — глобальная карта: все города + сила армий
//   POST /api/attack         — {city, target, power} — PvP-набег (бой на сервере)
// Админ (заголовок X-Admin-Token, токен из /api/admin/login):
//   POST /api/admin/login    — {password}
//   POST /api/admin/clear-chat
//   POST /api/admin/edit     — {city, patch:{heroLvl,dukats,...}}
//   POST /api/admin/ban      — {city, banned:true|false}
//
// Данные: ./data/players.json, ./data/chat.json, ./data/attacks.json
//
// ЧТО ДАЛЬШЕ ДЛЯ «ТЫСЯЧ ИГРОКОВ» (план миграции):
//  1) Клиент перестаёт быть авторитетом: ресурсы, стройка, волны и
//     подземелья считаются на сервере, клиент только показывает и шлёт команды.
//  2) WebSocket (реалтайм-чат без опроса), БД SQLite → Postgres, JWT, rate-limit.
//  3) Донат: реальный платёжный провайдер (ЮKassa/Stripe) присылает подтверждение
//     на /api/donate — начисление только после его чека.
//  4) Защита: серверная проверка наград, античит-сверки, бэкапы, лимиты атак.
// ============================================================

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = parseInt(process.argv[2] || process.env.PORT || '8087', 10);
// Пароль админа: только через переменную окружения. Никаких дефолтов.
const ADMIN_PASS = process.env.GA_ADMIN_PASS;
if (!ADMIN_PASS) console.log('⚠ Админ-пароль не задан: GA_ADMIN_PASS=пароль node server.js — админ-API недоступно');

const DATA_DIR = path.join(__dirname, 'data');
// версия клиентского файла game.html (md5) — для автообновления клиентов.
// Пересчитывается лениво (кэш 3 с): если перезалить game.html без перезапуска, версия всё равно обновится.
let CLIENT_CACHE = { v: 'none', t: 0 };
function getClientVer(){
  const now = Date.now();
  if (now - CLIENT_CACHE.t > 3000){
    try { CLIENT_CACHE.v = crypto.createHash('md5').update(fs.readFileSync(path.join(__dirname, 'game.html'))).digest('hex').slice(0, 8); } catch(e) {}
    CLIENT_CACHE.t = now;
  }
  return CLIENT_CACHE.v;
}
// ---------- ЮKassa: автоматическая оплата дукатов ----------
// YK_SHOP_ID и YK_SECRET_KEY — из ЛК ЮKassa (Интеграция → Ключи API). Без них — только тестовый режим.
// YK_API_URL — адрес API (по умолчанию боевой; для локальных тестов подменяется моком).
// GA_PUBLIC_URL — адрес игры для возврата после оплаты.
const YK_SHOP_ID = process.env.YK_SHOP_ID || '';
const YK_SECRET_KEY = process.env.YK_SECRET_KEY || '';
const YK_API_URL = (process.env.YK_API_URL || 'https://api.yookassa.ru/v3').replace(/\/+$/, '');
const GA_PUBLIC_URL = (process.env.GA_PUBLIC_URL || 'https://golden-age-server.onrender.com').replace(/\/+$/, '');
const YK_ON = !!(YK_SHOP_ID && YK_SECRET_KEY);
if (!YK_ON) console.log('⚠ Оплата дукатов по API не настроена: задай YK_SHOP_ID и YK_SECRET_KEY — работает только тестовый режим');
const PENDING_FILE = path.join(DATA_DIR, 'donate_pending.json');
const DONE_FILE = path.join(DATA_DIR, 'donate_done.json');
let donatePending = loadFile(PENDING_FILE, {});
let donateDone = loadFile(DONE_FILE, {});
const saveDonate = () => { saveFile(PENDING_FILE, donatePending); saveFile(DONE_FILE, donateDone); };
// Запрос к API ЮKassa (Basic Auth shopId:секретный ключ). Возвращает {status, json}; сетевые ошибки → status 0.
const https = require('https');
function ykRequest(method, urlPath, bodyObj, idempKey){
  return new Promise((resolve) => {
    let u;
    try { u = new URL(YK_API_URL + urlPath); } catch(e){ return resolve({ status: 0, json: {} }); }
    const isHttp = u.protocol === 'http:';
    const lib = isHttp ? http : https;
    const data = bodyObj ? JSON.stringify(bodyObj) : null;
    const rq = lib.request({
      hostname: u.hostname,
      port: u.port || (isHttp ? 80 : 443),
      path: u.pathname + u.search,
      method,
      headers: Object.assign({
        'Authorization': 'Basic ' + Buffer.from(YK_SHOP_ID + ':' + YK_SECRET_KEY).toString('base64'),
        'Content-Type': 'application/json'
      }, idempKey ? { 'Idempotence-Key': idempKey } : {}, data ? { 'Content-Length': Buffer.byteLength(data) } : {}),
      timeout: 15000
    }, (r) => {
      let d = '';
      r.on('data', (c) => { d += c; });
      r.on('end', () => { try { resolve({ status: r.statusCode, json: d ? JSON.parse(d) : {} }); } catch(e){ resolve({ status: r.statusCode, json: {} }); } });
    });
    rq.on('timeout', () => { try { rq.destroy(); } catch(e){} resolve({ status: 0, json: {} }); });
    rq.on('error', () => resolve({ status: 0, json: {} }));
    if (data) rq.write(data);
    rq.end();
  });
}
// Страховка от пропавшего вебхука: при sync проверяем необработанные платежи через API ЮKassa.
// Проверка каждого платежа не чаще 1 раза в 30 с; идемпотентность — через donate_done.
async function settleDonatePending(){
  if (!YK_ON) return;
  const now = Date.now();
  let changed = false;
  for (const pid in donatePending){
    const p = donatePending[pid];
    if (now - (p.lastCheck || 0) < 10000) continue;
    p.lastCheck = now; changed = true;
    const chk = await ykRequest('GET', '/payments/' + encodeURIComponent(pid), null, null);
    if (chk.status !== 200 || !chk.json || chk.json.status !== 'succeeded' || !chk.json.paid) continue;
    const md = chk.json.metadata || {};
    const pack = PACKS[md.pack];
    if (!pack) continue;
    const amt = parseFloat((chk.json.amount && chk.json.amount.value) || '0');
    if (Math.abs(amt - pack.price) > 0.01) continue;
    const pk = keyOf(p.city);
    if (!players[pk]) players[pk] = emptyPlayer(p.city);
    players[pk].ducats = (players[pk].ducats || 0) + pack.ducats;
    savePlayers();
    donateDone[pid] = { city: players[pk].city, pack: md.pack, ducats: pack.ducats, ts: Date.now() };
    delete donatePending[pid];
    changed = true;
    pushChat(players[pk].city, '💎 «' + players[pk].city + '» пополнил запас дукатов: +' + pack.ducats, true, null);
  }
  if (changed) saveDonate();
}

const DATA_FILE = path.join(DATA_DIR, 'players.json');
const CHAT_FILE = path.join(DATA_DIR, 'chat.json');
const ATTACK_FILE = path.join(DATA_DIR, 'attacks.json');

let players = loadFile(DATA_FILE, {});
let chat = loadFile(CHAT_FILE, []);
const ALLIANCE_FILE = path.join(DATA_DIR, 'alliances.json');
let alliances = loadFile(ALLIANCE_FILE, {});
let attacks = loadFile(ATTACK_FILE, []);
let adminToken = null; // живёт до перезапуска сервера

// ---------- подкрепления и групповые штурмы ----------
const RAID_FILE = path.join(DATA_DIR, 'raids.json');
let raids = loadFile(RAID_FILE, {}); // targetKey → {id, target, initiator, ikey, end, members:[{city,key,power}]}
const saveRaids = () => saveFile(RAID_FILE, raids);
const REINF_TRAVEL = process.env.GA_TEST ? 3000 : 60000;  // подкрепление идёт до цели
const REINF_HOLD  = 60*60000;                             // стоит в гарнизоне союзника
const RAID_MAX = 5;                                       // штурм до 5 городов
const rateReinf = {}; // город → ts последнего подкрепления
// ленивое оседание: подкрепления доехали, штурмы закончились/рассыпались
function settleWorld(now){
  Object.keys(players).forEach(k => {
    const pl = players[k];
    if (pl.reinfOut && pl.reinfOut.end <= now){
      const def = players[keyOf(pl.reinfOut.to)];
      if (def){
        def.reinf = (def.reinf || []).filter(r => (r.expire || 0) > now && r.key !== k);
        def.reinf.push({ from: pl.city, key: k, power: pl.reinfOut.power, hero: !!pl.reinfOut.hero, expire: now + REINF_HOLD });
      }
      delete pl.reinfOut;
      savePlayers();
    }
  });
  Object.keys(raids).forEach(tk => {
    const r = raids[tk];
    if (now > r.end + 5*60000){
      const def = players[tk];
      if (def && def.incoming && def.incoming.raidId === r.id) delete def.incoming;
      delete raids[tk];
      saveRaids();
    }
  });
  Object.keys(players).forEach(k => {
    const pl = players[k];
    if (pl.incoming && !pl.incoming.claimed && now > pl.incoming.end + 10*60000) delete pl.incoming;
    if (pl.pvpRaid && now > pl.pvpRaid.end + 10*60000) delete pl.pvpRaid;
    if (pl.reinf) pl.reinf = pl.reinf.filter(r => (r.expire || 0) > now);
  });
}
// полная оборона цели: собственная армия + подкрепления союзников
function defPowerOf(def, now){
  const base = def.armyPower || 0;
  const reinf = (def.reinf || []).filter(r => (r.expire || 0) > now).reduce((s, r) => s + (r.power || 0), 0);
  return Math.round(base + reinf);
}

function loadFile(f, def){
  try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch(e){ return def; }
}
function saveFile(f, obj){
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(f, JSON.stringify(obj, null, 2));
  } catch(e){ console.error('Не удалось сохранить ' + f + ':', e.message); }
}
const savePlayers = () => saveFile(DATA_FILE, players);
const saveChat = () => saveFile(CHAT_FILE, chat);
const saveAttacks = () => saveFile(ATTACK_FILE, attacks);
const saveAlliances = () => saveFile(ALLIANCE_FILE, alliances);
function keyOf(name){ return String(name || '').toLowerCase().trim(); }

function send(res, code, obj){
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Content-Type,X-Admin-Token',
    'Access-Control-Allow-Methods': 'GET,POST,OPTIONS'
  });
  res.end(JSON.stringify(obj));
}
function body(req){
  return new Promise((ok, bad) => {
    let b = '';
    req.on('data', c => { b += c; if (b.length > 1e6) req.destroy(); });
    req.on('end', () => { try { ok(b ? JSON.parse(b) : {}); } catch(e){ bad(e); } });
    req.on('error', bad);
  });
}
const clampInt = (v, min, max) => Math.max(min, Math.min(max, Math.round(Number(v) || 0)));

// Пакеты дукатов — должны совпадать с DPACKS в игре
const PACKS = { p100: { ducats: 100, price: 99, name: 'Горсть дукатов' }, p500: { ducats: 500, price: 449, name: 'Кошель дукатов' }, p1200: { ducats: 1200, price: 999, name: 'Сундук дукатов' } };

function emptyPlayer(city){
  // координаты на глобальной карте: стабильный хеш имени → 40×40
  const h = crypto.createHash('md5').update(keyOf(city)).digest();
  const x = h[0] % 40, y = h[1] % 40;
  return { city: city, x: x, y: y, heroLvl: 1, dungeon: 1, wave: 0, rep: 0,
           endlessBest: 0, ducats: 0, armyPower: 0, wall: 1,
           gold: 0, food: 0, updated: Date.now(), banned: false };
}
function pushChat(city, text, sys, tag){
  chat.push({ id: chat.length ? chat[chat.length-1].id + 1 : 1,
              city: sys ? '' : city, text: String(text).slice(0, 200), ts: Date.now(),
              sys: !!sys, tag: tag || null });
  while (chat.length > 200) chat.shift();
  saveChat();
}
const rateChat = {};   // город → ts последнего сообщения (3 с)
const rateAttack = {}; // город → ts последней атаки (60 с)
// ---------- игра и PWA ----------
function serveStatic(res, data, type){
  res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-cache' });
  res.end(data);
}
const MANIFEST_JSON = JSON.stringify({
  name: 'Летопись Королевства', short_name: 'Летопись', lang: 'ru',
  start_url: '/', scope: '/', display: 'standalone',
  background_color: '#101a2a', theme_color: '#101a2a',
  icons: [
    { src: '/icon-192.png', sizes: '192x192', type: 'image/png' },
    { src: '/icon-512.png', sizes: '512x512', type: 'image/png' }
  ]
});
const SW_JS = `
const CACHE = 'golden-age-v1';
self.addEventListener('install', function(e){ self.skipWaiting(); });
self.addEventListener('activate', function(e){ e.waitUntil(self.clients.claim()); });
// кэшируем только саму игру (запросы страницы) — network-first: свежая версия скачивается,
// кэш работает офлайн. API-запросы не перехватываем — они всегда идут на сервер.
self.addEventListener('fetch', function(e){
  if (e.request.mode === 'navigate'){
    e.respondWith(fetch(e.request).then(function(r){
      const cp = r.clone();
      caches.open(CACHE).then(function(cc){ cc.put(e.request, cp); });
      return r;
    }).catch(function(){ return caches.match(e.request); }));
  }
});
`;
const ICON192_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAMAAAADACAMAAABlApw1AAAAllBMVEX/6ajwyWrJpEoQGioQGSkQGSgQGScRGSYRGSUQGSYSGCMSGCISGCETGCATGB8SGCARGSQRGCQRGCMbFAkZFAwZFAsZFAoZFAkYFQ8YFQ4YFA4YFA0YFAwXFRIXFREXFRAXFQ8UFxwUFxsVFxkUFxoUFxkVFhkTFx4TFx0TFxwWFhYVFhgVFhcVFhYWFhUWFhQWFRMWFRKqh9eGAAACBUlEQVR42u3ZyU4cQRBF0WyGhgZs5tk282gz/f/PIZCQWuqyFMoXkU0o713mouKddZXF0MpHsReWAitfRd5oMD+UUNrsjxMAMO4PE5TloGYAUXda7Y8SAADQPWAc1Mz+qDsAjIIxgNaAcZP9kYApQuSNSWif82MvTJJXVpIHAIAKWE0eAABzBoxmq3rvGLClNTCo6r06AHMHbGsNDKp6ry4/YEdrYFDVe3UAAKiANa2BQVXv1eUHrGsNDKp6rw4AgHkCRk71DdgQ8gIoGwAAAJAdsCnkBVA2AADQPeCHkBdA2VB+CnkBlA0AAHxfwO50AP4LuBPyAigbAADoHnAv5AVQNgAAACA74EHIC6BsKBdCXgBlAwAA3QMuhbwAygYAAABkB1wLeQGUDQAAAMgOuBHy+j+gbMgPuBLyAigbyq2QF0DZkB/wV8gLoGwAAABAdsA/IS+AsgEAAADZAU9CXgBlAwAA3QMehbwAyobyLOQFUDYAAAAgO+BFyAugbAAAoBVgYSAvwNC3F7oBvBprDjDuAgCge8CbseYA467y21hzgHEXAADdA/4Yaw4w7gIAAEB2wJmx5gDjLgAAAGQHnBtrDjDuyg84MtYcYNwFAIAKOE4egLkDTpKXH3CaPAAAAGQH/EoeAAAqYC95+QH7yQMAAEB2wEHyAAAAkB1wmDwAAHoHvANsJfVZ11YKngAAAABJRU5ErkJggg==';
const ICON512_B64 = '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';
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const p = url.pathname;
  if (req.method === 'OPTIONS') return send(res, 204, {});
  try {
    // ---------- игра и PWA ----------
    if (req.method === 'GET' && (p === '/' || p === '/index.html' || p === '/game.html')){
      try { const gh = fs.readFileSync('./game.html'); return serveStatic(res, Buffer.from(gh.toString('utf8').replace(/__BUILD__/g, getClientVer())), 'text/html; charset=utf-8'); }
      catch(e){ return send(res, 404, { error: 'Игра не найдена: положите файл game.html рядом с server.js' }); }
    }
    if (req.method === 'GET' && p === '/manifest.json') return serveStatic(res, Buffer.from(MANIFEST_JSON), 'application/manifest+json');
    if (req.method === 'GET' && p === '/sw.js') return serveStatic(res, Buffer.from(SW_JS), 'application/javascript');
    if (req.method === 'GET' && p === '/icon-192.png') return serveStatic(res, Buffer.from(ICON192_B64, 'base64'), 'image/png');
    if (req.method === 'GET' && p === '/icon-512.png') return serveStatic(res, Buffer.from(ICON512_B64, 'base64'), 'image/png');

    // ---------- база ----------
    if (req.method === 'GET' && p === '/api/health'){
      return send(res, 200, { ok: true, name: 'Летопись Королевства', version: 2, clientVersion: getClientVer(),
        players: Object.keys(players).length, chat: chat.length, admin: !!ADMIN_PASS });
    }
    if (req.method === 'POST' && p === '/api/sync'){
      const b = await body(req);
      if (!b.city) return send(res, 400, { error: 'city required' });
      const k = keyOf(b.city);
      const prev = players[k];
      if (prev && prev.banned) return send(res, 403, { error: 'Город забанен' });
      const pl = prev || emptyPlayer(b.city);
      pl.lastSeen = Date.now();
      // админ-сброс: не принимаем рейтинги, пока клиент не подтвердит обнуление
      if (pl.hardReset && !b.resetAck){
        return send(res, 200, { ok: true, name: 'Летопись Королевства', hardReset: true,
          incoming: pl.incoming || null, lastRaid: pl.lastRaid || null });
      }
      if (pl.hardReset && b.resetAck) delete pl.hardReset;
      settleWorld(Date.now());
      // рейтинг-поля: только вверх (нельзя откатить рекорд)
      pl.heroLvl = Math.max(pl.heroLvl || 1, clampInt(b.heroLvl, 1, 1e6));
      pl.dungeon = Math.max(pl.dungeon || 1, clampInt(b.dungeon, 1, 1e6));
      pl.wave = Math.max(pl.wave || 0, clampInt(b.wave, 0, 1e6));
      pl.rep = Math.max(pl.rep || 0, clampInt(b.rep, 0, 100));
      pl.endlessBest = Math.max(pl.endlessBest || 0, clampInt(b.endlessBest, 0, 1e6));
      pl.ducats = Math.max(pl.ducats || 0, clampInt(b.dukats, 0, 1e9));
      // боевые поля — перезаписываются (нужны для честного PvP)
      pl.armyPower = clampInt(b.armyPower, 0, 1e9);
      pl.wall = clampInt(b.wall, 0, 100);
      pl.gold = clampInt(b.gold, 0, 1e9);
      pl.food = clampInt(b.food, 0, 1e9);
      pl.shieldUntil = clampInt(b.shieldUntil, 0, Date.now() + 48*3600000);
      if (b.alliance) pl.alliance = String(b.alliance).slice(0, 30);
      // перенос при переименовании: рейтинги с старой записи переезжают на новую
      if (b.renameFrom){
        const oldK = keyOf(b.renameFrom);
        if (oldK && oldK !== k && players[oldK]){
          const old = players[oldK];
          pl.heroLvl = Math.max(pl.heroLvl, old.heroLvl || 1);
          pl.dungeon = Math.max(pl.dungeon, old.dungeon || 1);
          pl.wave = Math.max(pl.wave, old.wave || 0);
          pl.rep = Math.max(pl.rep, old.rep || 0);
          pl.endlessBest = Math.max(pl.endlessBest, old.endlessBest || 0);
          pl.ducats = Math.max(pl.ducats, old.ducats || 0);
          pl.armyPower = Math.max(pl.armyPower, old.armyPower || 0);
          if (old.alliance){
            pl.alliance = old.alliance;
            const al = alliances[keyOf(old.alliance)];
            if (al){
              al.members = al.members.map(m => (m === oldK ? k : m));
              if (al.leader === old.city) al.leader = pl.city;
              saveAlliances();
            }
          }
          delete players[oldK];
          pushChat('', '🏫 «' + old.city + '» переименован в «' + pl.city + '»', true);
        }
      }
      await settleDonatePending();
      pl.updated = Date.now();
      players[k] = pl;
      savePlayers();
      return send(res, 200, { ok: true, name: 'Летопись Королевства',
        incoming: pl.incoming || null, lastRaid: pl.lastRaid || null,
        reinf: (pl.reinf && pl.reinf.length) ? pl.reinf : null,
        reinfOut: pl.reinfOut || null,
        lootIn: pl.lootIn || null,
        saved: { gold: pl.gold || 0, food: pl.food || 0, ducats: pl.ducats || 0, heroLvl: pl.heroLvl || 1, dungeon: pl.dungeon || 1, wave: pl.wave || 0, rep: pl.rep || 0, endlessBest: pl.endlessBest || 0, wall: pl.wall || 0, shieldUntil: pl.shieldUntil || 0, alliance: pl.alliance || null },
        clientVersion: getClientVer(),
        donateGrant: (function(){ const ds = clampInt(b.donateSeen, 0, 1e15) || 0; const arr = Object.values(donateDone).filter(g => g.city === pl.city && g.ts > ds); return arr.length ? arr.map(g => ({ ts: g.ts, ducats: g.ducats })) : null; })() });
    }
    if (req.method === 'GET' && p === '/api/leaderboard'){
      const arr = Object.values(players).filter(x => !x.banned)
        .sort((a, b) => (b.heroLvl - a.heroLvl) || (b.dungeon - a.dungeon) || (b.endlessBest - a.endlessBest))
        .slice(0, 50);
      return send(res, 200, { players: arr });
    }
    if (req.method === 'POST' && p === '/api/register'){
      const b = await body(req);
      if (!b.city || !b.password || String(b.password).length < 4)
        return send(res, 400, { error: 'Нужно имя города и пароль (4+ символов)' });
      const k = keyOf(b.city);
      if (players[k] && players[k].pass) return send(res, 409, { error: 'Город уже зарегистрирован' });
      const salt = crypto.randomBytes(8).toString('hex');
      players[k] = Object.assign(players[k] || emptyPlayer(b.city), {
        pass: crypto.scryptSync(String(b.password), salt, 16).toString('hex'),
        salt: salt,
        token: crypto.randomBytes(16).toString('hex')
      });
      savePlayers();
      pushChat('', '🏰 «' + b.city + '» основан на глобальной карте!', true);
      return send(res, 200, { ok: true, token: players[k].token });
    }
    if (req.method === 'POST' && p === '/api/login'){
      const b = await body(req);
      const pl = players[keyOf(b.city || '')];
      if (!pl || !pl.pass || crypto.scryptSync(String(b.password || ''), pl.salt, 16).toString('hex') !== pl.pass)
        return send(res, 401, { error: 'Неверное имя города или пароль' });
      pl.token = crypto.randomBytes(16).toString('hex');
      savePlayers();
      return send(res, 200, { ok: true, token: pl.token });
    }
    if (req.method === 'POST' && p === '/api/donate'){
      const b = await body(req);
      const pack = PACKS[b.pack];
      if (!pack) return send(res, 400, { error: 'Неизвестный набор' });
      // Тестовый режим: работает только когда не заданы YK_SHOP_ID/YK_SECRET_KEY.
      if (YK_ON) return send(res, 403, { error: 'Тестовое начисление отключено: оплата только через платёжную страницу ЮKassa' });
      const k = keyOf(b.city || '');
      if (!players[k]) players[k] = emptyPlayer(b.city);
      players[k].ducats = (players[k].ducats || 0) + pack.ducats;
      savePlayers();
      return send(res, 200, { ok: true, ducats: players[k].ducats, note: 'тестовый платёж принят сервером' });
    }

    // ---------- оплата дукатов через ЮKassa ----------
    if (req.method === 'GET' && p === '/api/donate-info'){
      return send(res, 200, { online: YK_ON, packs: Object.keys(PACKS).map(pk => ({ id: pk, ducats: PACKS[pk].ducats, price: PACKS[pk].price })) });
    }
    if (req.method === 'POST' && p === '/api/donate-create'){
      if (!YK_ON) return send(res, 503, { error: 'Оплата по API не настроена на сервере (YK_SHOP_ID / YK_SECRET_KEY)' });
      const b = await body(req);
      const k = keyOf(b.city || '');
      const pl = players[k];
      if (!pl) return send(res, 403, { error: 'Сначала подключитесь к серверу (синхронизация)' });
      if (pl.banned) return send(res, 403, { error: 'Город забанен админом' });
      const pack = PACKS[b.pack];
      if (!pack || !pack.price) return send(res, 400, { error: 'Неизвестный набор' });
      const pay = await ykRequest('POST', '/payments', {
        amount: { value: pack.price.toFixed(2), currency: 'RUB' },
        capture: true,
        confirmation: { type: 'redirect', return_url: GA_PUBLIC_URL + '/game.html' },
        description: 'Летопись Королевства: ' + pack.name,
        metadata: { city: pl.city, pack: b.pack }
      }, crypto.randomUUID());
      if (pay.status !== 200 || !pay.json || !pay.json.id) {
        const ykDetail = pay.status === 0 ? 'нет связи с api.yookassa.ru (таймаут/сеть)' :
          (pay.status === 401 ? '401: ЮKassa не приняла ключи — проверь YK_SHOP_ID и YK_SECRET_KEY в настройках Render (без кавычек и пробелов) и сверь их с ЛК ЮKassa → Интеграция → Ключи API' :
          (String(pay.status) + ': ' + ((pay.json && (pay.json.description || pay.json.error || pay.json.errorCode)) || 'ответ без описания')));
        console.log('⚠ donate-create: ЮKassa отклонила платёж —', ykDetail);
        return send(res, 502, { error: 'Платёжный сервис недоступен (' + ykDetail + ')' });
      }
      donatePending[pay.json.id] = { city: pl.city, pack: b.pack, created: Date.now() };
      for (const pid in donatePending) if (Date.now() - donatePending[pid].created > 86400000) delete donatePending[pid];
      saveDonate();
      const cUrl = pay.json.confirmation && pay.json.confirmation.confirmation_url;
      if (!cUrl) return send(res, 502, { error: 'Платёжный сервис не вернул ссылку на оплату' });
      return send(res, 200, { ok: true, url: cUrl });
    }
    if (req.method === 'POST' && p === '/api/yk-webhook'){
      if (!YK_ON) return send(res, 503, { error: 'Оплата по API не настроена' });
      const b = await body(req);
      if (b.event !== 'payment.succeeded' || !b.object || !b.object.id) return send(res, 200, { ok: true });
      const pid = String(b.object.id);
      if (donateDone[pid]) return send(res, 200, { ok: true, note: 'уже обработано' });
      // Телу вебхука не доверяем: перепроверяем платёж через API своими ключами
      const chk = await ykRequest('GET', '/payments/' + encodeURIComponent(pid), null, null);
      if (chk.status === 0) return send(res, 500, { error: 'Проверка платежа не удалась' }); // ЮKassa повторит доставку
      if (chk.status !== 200 || !chk.json || chk.json.status !== 'succeeded' || !chk.json.paid)
        return send(res, 200, { ok: true, note: 'платёж не подтверждён API' });
      const md = chk.json.metadata || {};
      const pack = PACKS[md.pack];
      const cname = String(md.city || '');
      if (!pack || !cname) return send(res, 200, { ok: true, note: 'нет наших метаданных' });
      const amt = parseFloat((chk.json.amount && chk.json.amount.value) || '0');
      if (Math.abs(amt - pack.price) > 0.01) return send(res, 200, { ok: true, note: 'сумма не совпала' });
      const k = keyOf(cname);
      if (!players[k]) players[k] = emptyPlayer(cname);
      players[k].ducats = (players[k].ducats || 0) + pack.ducats;
      savePlayers();
      donateDone[pid] = { city: players[k].city, pack: md.pack, ducats: pack.ducats, ts: Date.now() };
      delete donatePending[pid];
      saveDonate();
      pushChat(players[k].city, '💎 «' + players[k].city + '» пополнил запас дукатов: +' + pack.ducats, true, null);
      return send(res, 200, { ok: true });
    }

    // ---------- чат ----------
    if (req.method === 'GET' && p === '/api/chat'){
      const since = parseInt(url.searchParams.get('since') || '0', 10) || 0;
      return send(res, 200, { messages: chat.filter(m => m.id > since) });
    }
    if (req.method === 'POST' && p === '/api/chat'){
      const b = await body(req);
      const k = keyOf(b.city || '');
      const pl = players[k];
      if (!pl) return send(res, 403, { error: 'Сначала подключитесь к серверу (синхронизация)' });
      if (pl.banned) return send(res, 403, { error: 'Город забанен админом' });
      const now = Date.now();
      if (now - (rateChat[k] || 0) < 3000) return send(res, 429, { error: 'Слишком часто — подождите пару секунд' });
      rateChat[k] = now;
      const text = String(b.text || '').trim();
      if (!text) return send(res, 400, { error: 'Пустое сообщение' });
      pushChat(pl.city, text, false, pl.alliance || null);
      return send(res, 200, { ok: true });
    }

    // ---------- глобальная карта и PvP ----------
    if (req.method === 'GET' && p === '/api/map'){
      const arr = Object.values(players).filter(x => !x.banned).map(x => ({
        city: x.city, x: x.x, y: x.y, heroLvl: x.heroLvl, armyPower: x.armyPower || 0,
        wall: x.wall || 1, dungeon: x.dungeon, endlessBest: x.endlessBest || 0,
        shieldUntil: x.shieldUntil || 0, alliance: x.alliance || null,
        lastSeen: x.lastSeen || 0
      }));
      const raidArr = Object.values(raids).map(r => ({ id: r.id, target: r.target,
        initiator: r.initiator, members: r.members.map(m => m.city),
        count: r.members.length, max: RAID_MAX, end: r.end }));
      return send(res, 200, { cities: arr, raids: raidArr });
    }
    if (req.method === 'POST' && p === '/api/attack'){
      const b = await body(req);
      const ak = keyOf(b.city || ''), dk = keyOf(b.target || '');
      if (!ak || !dk) return send(res, 400, { error: 'Нужны имена атакующего и цели' });
      if (ak === dk) return send(res, 400, { error: 'На себя нападать нельзя' });
      const att = players[ak], def = players[dk];
      if (!att || !def) return send(res, 404, { error: 'Один из городов не найден' });
      if (att.banned) return send(res, 403, { error: 'Ваш город забанен' });
      if (def.banned) return send(res, 403, { error: 'Цель забанена' });
      const now = Date.now();
      if (att.alliance && def.alliance && att.alliance === def.alliance)
        return send(res, 403, { error: 'На союзников по альянсу нападать нельзя' });
      if ((def.shieldUntil || 0) > now)
        return send(res, 403, { error: 'На цель наложен щит — атака невозможна до ' + new Date(def.shieldUntil).toLocaleString('ru-RU') });
      if (now - (rateAttack[ak] || 0) < 60000) return send(res, 429, { error: 'Набеги не чаще 1 раза в минуту' });
      rateAttack[ak] = now;
      // марш: войска идут до цели ~ минуту, жертва получает оповещение и может подготовиться
      const eta = process.env.GA_TEST ? 3000 : 60000;
      const power = clampInt(b.power, 0, 1e9);
      if (b.coop){
        // групповой штурм: до 5 городов, союзники могут присоединиться до прибытия войска
        const rid = 'r' + now.toString(36) + Math.floor(Math.random()*1e5);
        raids[dk] = { id: rid, target: def.city, initiator: att.city, ikey: ak, end: now + eta,
          members: [{ city: att.city, key: ak, power: power }] };
        def.incoming = { from: att.city, key: ak, end: now + eta, power: power, coop: true, raidId: rid };
        att.pvpRaid = { target: dk, end: now + eta };
        saveRaids(); savePlayers();
        pushChat('', '⚔ «' + att.city + '» объявляет групповой штурм на «' + def.city + '» (1/' + RAID_MAX + '). Присоединиться можно на Карте до прибытия войска', true);
        return send(res, 200, { ok: true, eta: eta, target: def.city, raidId: rid });
      }
      def.incoming = { from: att.city, key: ak, end: now + eta, power: power };
      att.pvpRaid = { target: dk, end: now + eta };
      savePlayers();
      pushChat('', '⚔ «' + att.city + '» объявляет набег на «' + def.city + '» — войско в пути (~1 мин)', true);
      return send(res, 200, { ok: true, eta: eta, target: def.city });
    }
    if (req.method === 'POST' && p === '/api/attack-arrive'){
      const b = await body(req);
      const ak = keyOf(b.city || ''), dk = keyOf(b.target || '');
      if (!ak || !dk) return send(res, 400, { error: 'Нужны имена атакующего и цели' });
      const att = players[ak], def = players[dk];
      if (!att || !def) return send(res, 404, { error: 'Один из городов не найден' });
      if (!att.pvpRaid || att.pvpRaid.target !== dk)
        return send(res, 409, { error: 'Активного марша на этот город нет' });
      const inc = def.incoming;
      if (!inc || inc.key !== ak)
        return send(res, 409, { error: 'Оповещение о набеге не найдено' });
      const now = Date.now();
      if (now < inc.end)
        return send(res, 409, { error: 'Войско ещё в пути (' + Math.ceil((inc.end - now)/1000) + ' с)' });
      inc.claimed = true;
      // групповой штурм: собираем всех присоединившихся
      let total = Math.round(inc.power || 0);
      let members = [att.city];
      if (inc.coop && raids[dk]){ const r = raids[dk]; total = r.members.reduce((s, m) => s + (m.power || 0), 0); members = r.members.map(m => m.city); }
      savePlayers();
      return send(res, 200, { ok: true,
        def: { power: defPowerOf(def, now), wall: def.wall || 0, name: def.city,
               reinf: (def.reinf || []).filter(r => (r.expire || 0) > now).map(r => ({ from: r.from, power: r.power, hero: r.hero })) },
        total: total, members: members });
    }
    if (req.method === 'POST' && p === '/api/attack-result'){
      const b = await body(req);
      const ak = keyOf(b.city || ''), dk = keyOf(b.target || '');
      if (!ak || !dk) return send(res, 400, { error: 'Нужны имена атакующего и цели' });
      const att = players[ak], def = players[dk];
      if (!att || !def) return send(res, 404, { error: 'Один из городов не найден' });
      const inc = def.incoming;
      if (!inc || inc.key !== ak)
        return send(res, 409, { error: 'Активного набега на этот город нет' });
      if (!inc.claimed)
        return send(res, 409, { error: 'Штурм ещё не начался — войско в пути' });
      const now = Date.now();
      const win = !!b.win;
      let lootG = 0, lootF = 0;
      const r = raids[dk];
      const isCoop = !!(r && r.ikey === ak);
      if (win){
        lootG = Math.round((def.gold || 0) * 0.2);
        lootF = Math.round((def.food || 0) * 0.2);
        def.gold = Math.max(0, (def.gold || 0) - lootG);
        def.food = Math.max(0, (def.food || 0) - lootF);
        if (isCoop){
          // лут делится между участниками пропорционально вкладу войск
          const total = r.members.reduce((s, m) => s + (m.power || 0), 0);
          r.members.forEach(m => {
            const p = players[m.key];
            if (!p) return;
            const share = total > 0 ? (m.power || 0) / total : 1/r.members.length;
            p.lootIn = { gold: Math.round(lootG * share), food: Math.round(lootF * share), ts: now, from: def.city };
          });
          savePlayers();
        }
      }
      def.lastRaid = { from: isCoop ? att.city + ' и союзники (' + r.members.length + ')' : att.city,
        win: win, gold: lootG, food: lootF, ts: now };
      def.reinf = []; // подкрепления израсходованы в обороне
      delete def.incoming;
      delete att.pvpRaid;
      if (isCoop) { delete raids[dk]; saveRaids(); }
      savePlayers();
      const rec = { id: attacks.length ? attacks[attacks.length-1].id + 1 : 1,
        from: att.city, to: def.city, win: win, lootG: lootG, lootF: lootF,
        atkPower: Math.round(inc.power || 0), defPower: Math.round(defPowerOf(def, now)), ts: now };
      attacks.push(rec);
      while (attacks.length > 100) attacks.shift();
      saveAttacks();
      pushChat('', (win ? (isCoop
                        ? '⚔ Групповой штурм «' + att.city + '» и союзников (' + r.members.length + ') взял «' + def.city + '»: награблено ' + lootG + ' 💰 и ' + lootF + ' 🌾'
                        : '⚔ «' + att.city + '» разграбил «' + def.city + '»: награблено ' + lootG + ' 💰 и ' + lootF + ' 🌾')
                        : (isCoop
                        ? '🛡 «' + def.city + '» отбил групповой штурм ' + r.members.length + ' городов!'
                        : '🛡 «' + def.city + '» отбил штурм «' + att.city + '»!')), true);
      return send(res, 200, { ok: true, lootGold: lootG, lootFood: lootF, defPower: rec.defPower });
    }

    // ---------- подкрепления и присоединение к штурму ----------
    if (req.method === 'POST' && p === '/api/reinforce'){
      const b = await body(req);
      const sk = keyOf(b.city || ''), dk = keyOf(b.target || '');
      if (!sk || !dk) return send(res, 400, { error: 'Нужны имена городов' });
      const s = players[sk], d = players[dk];
      if (!s || !d) return send(res, 404, { error: 'Один из городов не найден' });
      if (s.banned || d.banned) return send(res, 403, { error: 'Город забанен' });
      if (sk === dk) return send(res, 400, { error: 'Себе подкрепление не нужно' });
      if (!s.alliance || !d.alliance || s.alliance !== d.alliance)
        return send(res, 403, { error: 'Подкрепления можно отправлять только союзникам по альянсу' });
      const now = Date.now();
      if (now - (rateReinf[sk] || 0) < 60000) return send(res, 429, { error: 'Подкрепления не чаще 1 раза в минуту' });
      rateReinf[sk] = now;
      const power = clampInt(b.power, 0, 1e9);
      if (power <= 0) return send(res, 400, { error: 'Нулевая сила отряда' });
      s.reinfOut = { to: d.city, end: now + REINF_TRAVEL, power: power, hero: !!b.hero };
      settleWorld(now);
      savePlayers();
      pushChat('', '⚜ «' + s.city + '» отправляет подкрепление «' + d.city + '» (' + power + ' силы' + (b.hero ? ', с героем' : '') + ') — в пути ~1 мин', true);
      return send(res, 200, { ok: true, eta: REINF_TRAVEL, target: d.city });
    }
    if (req.method === 'POST' && p === '/api/raid-join'){
      const b = await body(req);
      const k = keyOf(b.city || '');
      const pl = players[k];
      if (!pl || pl.banned) return send(res, 403, { error: 'Подключитесь к серверу' });
      const r = raids[keyOf(b.target || '')];
      if (!r || Date.now() > r.end) return send(res, 409, { error: 'Активного штурма нет или войско уже прибыло' });
      if (r.members.length >= RAID_MAX) return send(res, 400, { error: 'Штурм уже полон (' + RAID_MAX + ')' });
      const dk2 = keyOf(r.target);
      const def = players[dk2];
      if (!def) return send(res, 404, { error: 'Цель не найдена' });
      if (k === dk2) return send(res, 400, { error: 'На себя нападать нельзя' });
      if (pl.alliance && def.alliance && pl.alliance === def.alliance)
        return send(res, 403, { error: 'На союзников по альянсу нападать нельзя' });
      if (r.members.some(m => m.key === k)) return send(res, 400, { error: 'Вы уже в этом штурме' });
      const power = clampInt(b.power, 0, 1e9);
      if (power <= 0) return send(res, 400, { error: 'Нулевая сила отряда' });
      r.members.push({ city: pl.city, key: k, power: power });
      saveRaids();
      pushChat('', '⚔ «' + pl.city + '» присоединился к штурму на «' + def.city + '» (' + r.members.length + '/' + RAID_MAX + ')', true);
      return send(res, 200, { ok: true, members: r.members.length, end: r.end });
    }

    // ---------- проверка имени города ----------
    if (req.method === 'POST' && p === '/api/check-name'){
      const b = await body(req);
      const name = String(b.name || '').trim().slice(0, 20);
      if (name.length < 2) return send(res, 400, { error: 'Имя города: минимум 2 символа' });
      const nk = keyOf(name);
      // своё текущее имя не считается «занятым» — можно оставить
      const taken = nk !== keyOf(b.city || '') && !!players[nk];
      return send(res, 200, { ok: true, name: name, taken: taken });
    }

    // ---------- альянсы ----------
    if (req.method === 'POST' && p === '/api/alliance/create'){
      const b = await body(req);
      const k = keyOf(b.city || '');
      const pl = players[k];
      if (!pl || pl.banned) return send(res, 403, { error: 'Подключитесь к серверу' });
      if (pl.alliance) return send(res, 400, { error: 'Вы уже в альянсе «' + pl.alliance + '» — сначала покиньте его' });
      const name = String(b.name || '').trim().slice(0, 20);
      if (name.length < 2) return send(res, 400, { error: 'Название альянса: 2-20 символов' });
      const nk = keyOf(name);
      if (alliances[nk]) return send(res, 409, { error: 'Альянс с таким названием уже есть' });
      alliances[nk] = { name: name, leader: pl.city, members: [k], created: Date.now() };
      pl.alliance = name;
      saveAlliances(); savePlayers();
      pushChat('', '⚜ «' + pl.city + '» основал альянс «' + name + '»! Вступить можно в вкладке Карта', true);
      return send(res, 200, { ok: true, alliance: name, leader: pl.city });
    }
    if (req.method === 'POST' && p === '/api/alliance/join'){
      const b = await body(req);
      const k = keyOf(b.city || '');
      const pl = players[k];
      if (!pl || pl.banned) return send(res, 403, { error: 'Подключитесь к серверу' });
      if (pl.alliance) return send(res, 400, { error: 'Вы уже в альянсе — сначала покиньте его' });
      const al = alliances[keyOf(b.name || '')];
      if (!al) return send(res, 404, { error: 'Альянс не найден' });
      if (al.members.length >= 50) return send(res, 400, { error: 'В альянсе уже 50 городов — лимит' });
      al.members.push(k);
      pl.alliance = al.name;
      saveAlliances(); savePlayers();
      pushChat('', '⚜ «' + pl.city + '» вступил в альянс «' + al.name + '» (' + al.members.length + '/50)', true);
      return send(res, 200, { ok: true, alliance: al.name, members: al.members.length });
    }
    if (req.method === 'POST' && p === '/api/alliance/leave'){
      const b = await body(req);
      const k = keyOf(b.city || '');
      const pl = players[k];
      if (!pl || !pl.alliance) return send(res, 400, { error: 'Вы не в альянсе' });
      const al = alliances[keyOf(pl.alliance)];
      pl.alliance = null;
      if (al){
        al.members = al.members.filter(m => m !== k);
        if (!al.members.length) delete alliances[keyOf(al.name)];
        else if (al.leader === pl.city) al.leader = players[al.members[0]] ? players[al.members[0]].city : al.leader;
        pushChat('', '⚜ «' + pl.city + '» покинул альянс «' + al.name + '»', true);
      }
      saveAlliances(); savePlayers();
      return send(res, 200, { ok: true });
    }
    if (req.method === 'GET' && p === '/api/alliance/info'){
      const al = alliances[keyOf(url.searchParams.get('name') || '')];
      if (!al) return send(res, 404, { error: 'Альянс не найден' });
      const members = al.members.map(mk => players[mk]).filter(Boolean)
        .map(x => ({ city: x.city, heroLvl: x.heroLvl, armyPower: x.armyPower || 0,
                    shieldUntil: x.shieldUntil || 0, lastSeen: x.lastSeen || 0,
                    leader: x.city === al.leader }));
      // лидер всегда первый — независимо от того, в сети он или нет
      members.sort((a, b) => (b.leader ? 1 : 0) - (a.leader ? 1 : 0) || (b.armyPower - a.armyPower));
      return send(res, 200, { name: al.name, leader: al.leader, total: al.members.length,
        power: members.reduce((s, m) => s + m.armyPower, 0), members: members.slice(0, 50) });
    }
    if (req.method === 'GET' && p === '/api/alliance/list'){
      const arr = Object.values(alliances).map(a => ({ name: a.name, leader: a.leader,
        members: a.members.length, power: a.members.reduce((s, mk) => s + (players[mk] ? (players[mk].armyPower || 0) : 0), 0) }))
        .sort((a, b) => b.power - a.power).slice(0, 30);
      return send(res, 200, { alliances: arr });
    }

    // ---------- админ ----------
    if (req.method === 'POST' && p === '/api/admin/login'){
      const b = await body(req);
      if (!ADMIN_PASS) return send(res, 503, { error: 'На сервере не задан GA_ADMIN_PASS' });
      if (String(b.password || '') !== ADMIN_PASS) return send(res, 401, { error: 'Неверный админ-пароль' });
      adminToken = crypto.randomBytes(24).toString('hex');
      return send(res, 200, { ok: true, adminToken: adminToken });
    }
    // проверка админ-токена на остальных админ-роутах
    if (p.indexOf('/api/admin/') === 0 && p !== '/api/admin/login'){
      if (!adminToken || req.headers['x-admin-token'] !== adminToken)
        return send(res, 401, { error: 'Нет прав администратора' });
    }
    if (req.method === 'POST' && p === '/api/admin/clear-chat'){
      chat = [];
      saveChat();
      pushChat('', '🧹 Админ очистил чат', true);
      return send(res, 200, { ok: true });
    }
    if (req.method === 'POST' && p === '/api/admin/edit'){
      const b = await body(req);
      const k = keyOf(b.city || '');
      if (!players[k]) return send(res, 404, { error: 'Город не найден' });
      const patch = b.patch || {};
      ['heroLvl','dungeon','wave','rep','endlessBest','ducats','armyPower','wall','gold','food'].forEach(f => {
        if (patch[f] === undefined) return;
        const v = patch[f];
        // строка с +/− — прибавить/убавить; число — установить
        if (typeof v === 'string' && (v[0] === '+' || v[0] === '-'))
          players[k][f] = Math.max(0, (players[k][f] || 0) + parseInt(v, 10) || 0);
        else
          players[k][f] = clampInt(v, 0, 1e9);
      });
      savePlayers();
      return send(res, 200, { ok: true, city: players[k].city,
        gold: players[k].gold || 0, food: players[k].food || 0, ducats: players[k].ducats || 0 });
    }
    if (req.method === 'POST' && p === '/api/admin/reset'){
      const b = await body(req);
      const k = keyOf(b.city || '');
      if (!players[k]) return send(res, 404, { error: 'Город не найден' });
      const pl = players[k];
      ['wave','rep','endlessBest','ducats','armyPower','gold','food'].forEach(f => { pl[f] = 0; });
      pl.heroLvl = 1; pl.dungeon = 1; pl.wall = 1;
      pl.hardReset = true;
      delete pl.reinf; delete pl.reinfOut; delete pl.lootIn;
      delete pl.incoming; delete pl.pvpRaid;
      // пароль города сбрасывается: игрок зарегистрируется заново и начнёт с нуля
      delete pl.pass; delete pl.salt; delete pl.token;
      savePlayers();
      pushChat('', '☄ Администратор обнулил прогресс города «' + pl.city + '»', true);
      return send(res, 200, { ok: true });
    }
    if (req.method === 'GET' && p === '/api/admin/list'){
      const arr = Object.values(players).map(x => ({ city: x.city,
        heroLvl: x.heroLvl || 1, dungeon: x.dungeon || 1, wave: x.wave || 0,
        ducats: x.ducats || 0, armyPower: x.armyPower || 0, wall: x.wall || 1,
        gold: x.gold || 0, food: x.food || 0, banned: !!x.banned,
        lastSeen: x.lastSeen || 0, alliance: x.alliance || null, hardReset: !!x.hardReset }));
      arr.sort((a, b) => a.city.localeCompare(b.city, 'ru'));
      return send(res, 200, { cities: arr });
    }
    if (req.method === 'POST' && p === '/api/admin/ban'){
      const b = await body(req);
      const k = keyOf(b.city || '');
      if (!players[k]) return send(res, 404, { error: 'Город не найден' });
      players[k].banned = !!b.banned;
      savePlayers();
      pushChat('', b.banned ? '🚫 «' + players[k].city + '» забанен админом' : '✔ «' + players[k].city + '» разбанен', true);
      return send(res, 200, { ok: true, banned: players[k].banned });
    }

    return send(res, 404, { error: 'not found' });
  } catch(e){
    return send(res, 500, { error: e.message });
  }
});

server.listen(PORT, () => {
  console.log('Летопись Королевства: сервер v2 слушает http://localhost:' + PORT);
  console.log('Данные: ' + DATA_DIR);
  if (!ADMIN_PASS) console.log('⚠ Админ-API отключено: перезапустите с GA_ADMIN_PASS=<пароль>');
});
