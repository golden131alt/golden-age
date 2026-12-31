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

// Папка данных (постоянное хранилище): GA_DATA_DIR, иначе /data если он есть (Amvera и др. PaaS),
// иначе data/ рядом с server.js (локально/VPS/Render).
const DATA_DIR = (() => {
  if (process.env.GA_DATA_DIR) return path.resolve(process.env.GA_DATA_DIR);
  try { if (fs.existsSync('/data') && fs.statSync('/data').isDirectory()) return '/data'; } catch(e){}
  return path.join(__dirname, 'data');
})();
// ---------- обновление приложений (APK/EXE): data/updates/version.json + файлы ----------
function loadAppUpdate(){
  try {
    const f = path.join(DATA_DIR, 'updates', 'version.json');
    if (fs.existsSync(f)){
      const j = JSON.parse(fs.readFileSync(f, 'utf8'));
      if (j && j.version) return j;
    }
  } catch(e){}
  return { version: '1.0.0', android: null, windows: null };
}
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
// Обработка уведомления ЮKassa в фоне (вебхук отвечает 200 сразу, чтобы ЮKassa не считала адрес недоступным).
async function processYkWebhook(pid){
  if (donateDone[pid]) return 'dup';
  // Телу вебхука не доверяем: перепроверяем платёж через API своими ключами
  const chk = await ykRequest('GET', '/payments/' + encodeURIComponent(pid), null, null);
  if (chk.status !== 200 || !chk.json || chk.json.status !== 'succeeded' || !chk.json.paid){
    if (chk.status === 0) console.log('⚠ yk-webhook: не удалось проверить платёж ' + pid + ' (сеть/таймаут) — подхватит sync');
    return 'not_paid';
  }
  const md = chk.json.metadata || {};
  const pack = PACKS[md.pack];
  const cname = String(md.city || '');
  if (!pack || !cname) return 'no_meta';
  const amt = parseFloat((chk.json.amount && chk.json.amount.value) || '0');
  if (Math.abs(amt - pack.price) > 0.01){ console.log('⚠ yk-webhook: сумма не совпала у ' + pid + ': ' + amt); return 'amount'; }
  if (donateDone[pid]) return 'dup';
  const k = keyOf(cname);
  if (!players[k]) players[k] = emptyPlayer(cname);
  players[k].ducats = (players[k].ducats || 0) + pack.ducats;
  savePlayers();
  donateDone[pid] = { city: players[k].city, pack: md.pack, ducats: pack.ducats, ts: Date.now() };
  delete donatePending[pid];
  saveDonate();
  pushChat(players[k].city, '💎 «' + players[k].city + '» пополнил запас дукатов: +' + pack.ducats, true, null);
  console.log('💎 ЮKassa: платёж ' + pid + ' — «' + players[k].city + '» +' + pack.ducats + ' дукатов');
  return 'ok';
}

// Страховка от пропавшего вебхука: при sync проверяем необработанные платежи через API ЮKassa.
// Проверка каждого платежа не чаще 1 раза в 3 с; идемпотентность — через donate_done.
async function settleDonatePending(){
  if (!YK_ON) return;
  const now = Date.now();
  let changed = false;
  for (const pid in donatePending){
    const p = donatePending[pid];
    if (donateDone[pid]){ delete donatePending[pid]; changed = true; continue; }
    if (now - (p.lastCheck || 0) < 3000) continue;
    p.lastCheck = now; changed = true;
    const chk = await ykRequest('GET', '/payments/' + encodeURIComponent(pid), null, null);
    if (chk.status !== 200 || !chk.json || chk.json.status !== 'succeeded' || !chk.json.paid) continue;
    const md = chk.json.metadata || {};
    const pack = PACKS[md.pack];
    if (!pack) continue;
    const amt = parseFloat((chk.json.amount && chk.json.amount.value) || '0');
    if (Math.abs(amt - pack.price) > 0.01) continue;
    if (donateDone[pid]) continue;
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

let players = loadPlayersFromShards() || loadFile(DATA_FILE, {});
let chat = loadFile(CHAT_FILE, []);
const ALLIANCE_FILE = path.join(DATA_DIR, 'alliances.json');
let alliances = loadFile(ALLIANCE_FILE, {});
let attacks = loadFile(ATTACK_FILE, []);
let adminToken = null; // живёт до перезапуска сервера
let adminTokenAt = 0;

// ---------- подкрепления и групповые штурмы ----------
const RAID_FILE = path.join(DATA_DIR, 'raids.json');
let raids = loadFile(RAID_FILE, {}); // targetKey → {id, target, initiator, ikey, end, members:[{city,key,power}]}
const saveRaids = () => saveFile(RAID_FILE, raids);
// ============================================================
// МИР: 40×40 клеток. Поход армии — 20 с за клетку (в GA_TEST 1 с),
// расстояние — евклидово между координатами городов, минимум 1 клетка.
// Альянсы: умения, которые участники покупают на выбор — ресурсами,
// кристаллами или дукатами; бонусы действуют на весь альянс.
// ============================================================
const WORLD_SIZE = 60;   // 60×60 = 3600 клеток (было 40×40 = 1600): запас под ~2000+ городов
const MARCH_SEC_PER_CELL = process.env.GA_TEST ? 1 : 20;
const MOVE_CD = process.env.GA_TEST ? 800 : 10 * 60000;      // перенос города — раз в 10 минут
const ALLY_PERK_MAX = 10;
const ALLY_PERKS = {
  march:   { name: '⚡ Скорость похода',    per: 0.03, desc: '−3% времени марша армии за уровень' },
  build:   { name: '🏗 Скорость стройки',   per: 0.03, desc: '−3% времени стройки за уровень' },
  atk:     { name: '⚔ Атака армии',        per: 0.02, desc: '+2% силы армии в бою за уровень' },
  def:     { name: '🛡 Защита армии',       per: 0.02, desc: '+2% обороны города в бою за уровень' },
  heroAtk: { name: '🗡 Атака героя',        per: 0.03, desc: '+3% атаки героя за уровень' },
  heroDef: { name: '❤ Стойкость героя',     per: 0.03, desc: '+3% здоровья героя за уровень' },
  prod:    { name: '🌾 Добыча города',      per: 0.02, desc: '+2% добычи ресурсов за уровень' },
  cap:     { name: '📦 Просторные склады',  per: 0.02, desc: '+2% вместимости складов и амбаров за уровень' }
};
// Уровень умения дробится на вложения: чтобы взять уровень L+1, нужно вложиться
// need(L) = 50 + 10·L раз (50, 60, …, 140 — всего 950 вложений на умение до ур.10).
// Храним al.perks[perk] = { lvl, prog }; старый формат (число) читаем как { lvl, prog: 0 }.
function allyPerkNeed(lvl){ return 50 + 10 * clampInt(lvl, 0, ALLY_PERK_MAX - 1); }
function perkState(al, perk){
  const v = al && al.perks ? al.perks[perk] : null;
  if (typeof v === 'number') return { lvl: clampInt(v, 0, ALLY_PERK_MAX), prog: 0 };
  if (v && typeof v === 'object') return { lvl: clampInt(v.lvl, 0, ALLY_PERK_MAX), prog: Math.max(0, clampInt(v.prog, 0, 1e6)) };
  return { lvl: 0, prog: 0 };
}
function allyPerk(name, perk){
  const al = name ? alliances[keyOf(name)] : null;
  if (!al) return 0;
  return perkState(al, perk).lvl;
}
// Ссылка города на альянс, которого нет (например, сервер перезапустился без диска, и data/ пуст) —
// снимаем, чтобы клиент не висел в «фантомном» альянсе.
// ---------- NPC-крепости, особые отряды и странствующий торговец ----------
// На карте мира стоят нейтральные крепости (не игроки). За победу над ними дают
// «особые отряды» (SPEC_UNITS) — их нельзя нанять в казарме. С шансом 1% в разорённой
// крепости находится странствующий торговец: если игрок правильно проведёт разговор,
// торговец поселяется в городе и открывает наёмную лавку (MERC_UNITS).
const NPCS = [
  // ЭНДГЕЙМ-КРЕПОСТИ: сильные гарнизоны (эндгейм-контент), у каждой свой СОСТАВ войск
  // (share — доли стандартных типов в %), поэтому контр-состав армии и особые отряды
  // решают исход. tier — условная ступень сложности (для подсказок в карточке).
  { id:'bandits',  name:'Логово разбойников', x:9,  y:8,  def:2600,  walls:2200, unit:'berserker',   count:8, cd:8*3600000,  tier:1,
    share:{ inf:60, mage:20, cav:20, treb:0 },
    desc:'Лагерь лесных разбойников за частоколом: ощетинившаяся пиками пехота и засады в кустах.' },
  { id:'griffins', name:'Гнездо грифонов',    x:46, y:10,  def:4400,  walls:3600, unit:'griffin',     count:5, cd:10*3600000, tier:2,
    share:{ inf:20, mage:40, cav:30, treb:10 },
    desc:'Скалистое гнездо на отрогах: тучи лучников и грифоны, пикирующие с высоты на требушеты.' },
  { id:'mercs',    name:'Лагерь наёмников',   x:30, y:16, def:3800,  walls:3000, unit:'landsknecht', count:8, cd:8*3600000,  tier:1,
    share:{ inf:50, mage:15, cav:35, treb:0 },
    desc:'Шатры вольных отрядов: тяжёлая конница и алебардщики, готовые драться за того, кто смелее.' },
  { id:'warlock',  name:'Башня колдуна',      x:14, y:45, def:7200,  walls:6000, unit:'warlock',     count:6, cd:12*3600000, tier:2,
    share:{ inf:25, mage:45, cav:15, treb:15 },
    desc:'Чёрная башня над оврагом: колдуны, град стрел и зачарованные баллисты.' },
  { id:'undead',   name:'Курган нежити',      x:44, y:47, def:11000,  walls:9000, unit:'cataphract',  count:6, cd:12*3600000, tier:3,
    share:{ inf:45, mage:10, cav:40, treb:5 },
    desc:'Древний курган: костяная конница в ржавой броне и стена щитов, не знающая страха.' },
  { id:'frost',    name:'Ледяная застава',    x:7,  y:30, def:18000, walls:15000, unit:'frost',       count:4, cd:16*3600000, tier:3,
    share:{ inf:35, mage:20, cav:25, treb:20 },
    desc:'Застава на северном склоне: ледяные великаны, снежные засады и баллисты на стенах. Эндгейм-цель.' }
];
const SPEC_UNITS = {
  // Особые отряды превосходят стандартные по силе (26–46 против 14–16) и имеют свою
  // «камень-ножницы-бумага» (SPEC_VS): сильны против одних типов, слабы против других.
  berserker:  { name:'Берсерк',              power:26 },
  griffin:    { name:'Наездник на грифоне',  power:34 },
  landsknecht:{ name:'Ландскнехт',           power:22 },
  warlock:    { name:'Тёмный маг',           power:30 },
  cataphract: { name:'Катафракт',            power:30 },
  frost:      { name:'Ледяной великан',      power:46 },
  crossbow:   { name:'Наёмный арбалетчик',   power:20 },
  condottiere:{ name:'Кондотьер',            power:30 }
};
// Контр-множители особых отрядов (зеркало клиентского SPEC_VS): строка юнита i — его
// множитель против типа j (стандартные inf/mage/cav/treb и особые). Нет записи = 1.
const SPEC_VS = {
  // пехота-элита: рубит конницу и катафрактов, но гибнет под стрелами и магией
  berserker:  { inf:1.10, mage:0.70, cav:1.55, treb:1.00, cataphract:1.30, griffin:0.80, landsknecht:1.10, warlock:0.65, frost:1.25, crossbow:0.70, condottiere:1.35 },
  // воздушная конница: гроза лучников, требушетов и колдунов, но уязвима для арбалетчиков и катафрактов
  griffin:    { inf:0.90, mage:1.55, cav:1.00, treb:1.45, cataphract:0.75, berserker:1.15, warlock:1.35, crossbow:0.70, landsknecht:0.95, condottiere:0.95, frost:1.00 },
  // наёмная пехота: держит конницу, слаба против лучников и магии
  landsknecht:{ inf:1.15, mage:0.75, cav:1.45, treb:1.00, cataphract:1.25, berserker:0.90, condottiere:1.30, crossbow:0.95, warlock:0.70, frost:0.85 },
  // тёмный маг: выжигает пехоту и берсерков, но беззащитен перед конницей и грифонами
  warlock:    { inf:1.50, mage:1.00, cav:0.65, treb:1.10, berserker:1.35, landsknecht:1.30, cataphract:0.70, griffin:0.65, condottiere:0.70, frost:1.10, crossbow:1.05 },
  // тяжёлая конница: давит лучников, требушеты и грифонов; вязнет в пехоте и под берсерками
  cataphract: { inf:0.65, mage:1.55, cav:1.00, treb:1.60, berserker:0.70, landsknecht:0.80, griffin:1.30, warlock:1.30, crossbow:0.70, condottiere:1.05, frost:0.65 },
  // ледяной великан: живая осадная башня — ломает пехоту и стены, но неповоротлив против конницы и арбалетчиков
  frost:      { inf:1.40, mage:1.00, cav:0.70, treb:1.00, berserker:1.20, landsknecht:1.35, cataphract:1.10, crossbow:0.75, condottiere:0.75, warlock:0.90, griffin:1.00 },
  // арбалетчик: пробивает броню — пехота, катафракты, великаны; слаб в ближнем бою с конницей
  crossbow:   { inf:1.45, mage:1.00, cav:0.65, treb:1.05, cataphract:1.30, frost:1.20, berserker:1.25, landsknecht:1.00, condottiere:0.75, griffin:1.25, warlock:0.95 },
  // кондотьер: конный капитан — рвёт лучников, колдунов и требушеты, но слаб против пехоты
  condottiere:{ inf:0.70, mage:1.50, cav:1.00, treb:1.40, berserker:0.75, landsknecht:0.70, cataphract:0.95, warlock:1.30, griffin:1.05, frost:1.25, crossbow:1.25 }
};
// ЭЛИТНЫЕ АРТЕФАКТЫ: уникальная добыча эндгейм-крепостей (не продаются в лавке).
// Выпадают за победу над своей крепостью с шансом chance, один раз (pl.elite — массив id).
const ELITE = {
  el_axe:    { id:'el_axe',     icon:'🪓', name:'Топор Берсерка',         slot:'weapon', npc:'bandits',  chance:0.04 },
  el_halberd:{ id:'el_halberd', icon:'🗡️', name:'Алебарда ландскнехта', slot:'weapon', npc:'mercs',    chance:0.04 },
  el_horn:   { id:'el_horn',    icon:'🪶', name:'Рог грифона',            slot:'amulet', npc:'griffins', chance:0.05 },
  el_tome:   { id:'el_tome',    icon:'📕', name:'Гримуар колдуна',        slot:'amulet', npc:'warlock',  chance:0.05 },
  el_helm:   { id:'el_helm',    icon:'🪖', name:'Шлем катафракта',        slot:'helm',   npc:'undead',   chance:0.06 },
  el_heart:  { id:'el_heart',   icon:'💎', name:'Сердце великана',        slot:'ring',   npc:'frost',    chance:0.06 },
  // уникальное снаряжение боссов: выдаётся всем, кто нанёс урон боссу при его убийстве
  bs_crown:  { id:'bs_crown',   icon:'👑', name:'Корона Пепельного дракона', slot:'helm',   npc:null, boss:true, chance:1 },
  bs_scepter:{ id:'bs_scepter', icon:'🦴', name:'Скипетр Короля-лича',       slot:'weapon', npc:null, boss:true, chance:1 },
  bs_heart:  { id:'bs_heart',   icon:'🪨', name:'Сердце горного титана',     slot:'amulet', npc:null, boss:true, chance:1 }
};
// ---------- БОССЫ (эндгейм для альянсов): один общий пул HP на весь сервер ----------
// Каждый удар игрока снимает часть HP босса (до 20% максимума), босс огрызается −6% силы
// армии. Когда HP падает до нуля, награду получают ВСЕ, кто нанёс ему урон: уникальный
// артефакт (один раз), 💎 и 💰. Босс возрождается через respawnMs.
const BOSSES = [
  { id:'dragon', name:'Пепельный дракон', icon:'🐉', x:30, y:7,  hp:60000, atk:180, respawnMs: 24*3600000, art:'bs_crown', gems:60, gold:9000,  tier:1,
    desc:'Древний дракон, спаливший северные пашни. В одиночку его не одолеть — бейте всем миром и альянсом.' },
  { id:'lich',   name:'Король-лич',       icon:'💀', x:5,  y:52, hp:80000, atk:210, respawnMs: 30*3600000, art:'bs_scepter', gems:80, gold:12000,  tier:2,
    desc:'Владыка мёртвых из затопленных склепов. Поднимает павших и глушит магию.' },
  { id:'titan',  name:'Горный титан',     icon:'🗿', x:54, y:54, hp:110000, atk:240, respawnMs: 36*3600000, art:'bs_heart',   gems:100, gold:16000, tier:3,
    desc:'Живая гора в броне из древних плит. Сокрушает стены одним ударом — свалить его можно только объединённым штурмом.' }
];
let BOSS_STATE = {};
try { BOSS_STATE = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'bosses.json'), 'utf8')) || {}; } catch(e){ BOSS_STATE = {}; }
function saveBossState(){ try { fs.mkdirSync(DATA_DIR, { recursive: true }); fs.writeFileSync(path.join(DATA_DIR, 'bosses.json'), JSON.stringify(BOSS_STATE)); } catch(e){} }
function bossNorm(b){
  const st = BOSS_STATE[b.id] || (BOSS_STATE[b.id] = {});
  if (typeof st.hp !== 'number' || st.hp > b.hp) st.hp = b.hp;
  if (!st.contributors || typeof st.contributors !== 'object') st.contributors = {};
  if (!st.score || typeof st.score !== 'object') st.score = {};   // вклад по вложенной силе (без ничьих от среза 15%)
  return st;
}
const BOSS_HIT_CD = process.env.GA_TEST ? 1000 : 45000;
function bossInfo(b){
  const st = bossNorm(b);
  const now = Date.now();
  if (st.hp <= 0 && (st.respawnAt || 0) <= now){ st.hp = b.hp; st.contributors = {}; st.respawnAt = 0; saveBossState(); }
  const dead = st.hp <= 0 && (st.respawnAt || 0) > now;
  return { id:b.id, name:b.name, icon:b.icon, x:b.x, y:b.y, hp: Math.max(0, st.hp), maxHp:b.hp, atk:b.atk, tier:b.tier || 1,
           desc:b.desc, art:b.art, gems:b.gems, gold:b.gold, dead, respawnAt: dead ? Math.max(0, (st.respawnAt || 0) - now) : 0,
           contributors: Object.keys(st.contributors || {}).length };
}
// Стартовая нормализация: если город игрока оказался на клетке NPC-крепости или босса
// (например, после переноса крепостей при расширении мира) — переселяем его на ближайшую
// свободную клетку, чтобы карта оставалась без наложений.
function repairReservedCells(){
  let moved = 0;
  for (const k in players){
    const pl = players[k]; if (!pl || pl.banned) continue;
    const rsv = NPCS.find(n => n.x === pl.x && n.y === pl.y) || BOSSES.find(b => b.x === pl.x && b.y === pl.y);
    if (!rsv) continue;
    let best = null, bestD = Infinity;
    for (let dy = -45; dy <= 45; dy++) for (let dx = -45; dx <= 45; dx++){
      const x = pl.x + dx, y = pl.y + dy;
      if (x < 0 || y < 0 || x >= WORLD_SIZE || y >= WORLD_SIZE) continue;
      const d = dx * dx + dy * dy; if (d >= bestD) continue;
      if (cellBusy(x, y, k)) continue;
      bestD = d; best = { x: x, y: y };
    }
    if (best){
      console.log('↔ «' + pl.city + '» перенесён с (' + pl.x + ',' + pl.y + ') на (' + best.x + ',' + best.y + '): на старой клетке ' + rsv.name);
      pl.x = best.x; pl.y = best.y; moved++;
    }
  }
  if (moved){ savePlayers(); console.log('↔ всего перенесено городов: ' + moved); }
}
// запускаем после полной инициализации модуля (savePlayers объявлен ниже по файлу)
setTimeout(function(){ try { repairReservedCells(); } catch(e){ console.error('repairReservedCells: ' + e.message); } }, 50);
// Уровни элитных артефактов: 1..ELITE_MAX_LVL. Повторная победа над крепостью-источником
// с шансом ELITE_UPGRADE_CHANCE (10%) повышает уровень артефакта на 1 (статы растут на +25% за уровень).
const ELITE_MAX_LVL = 5;
const ELITE_UPGRADE_CHANCE = 0.10;
function eliteOfNpc(id){ for (const k in ELITE){ if (ELITE[k].npc === id) return ELITE[k]; } return null; }
function eliteNorm(pl){
  if (!Array.isArray(pl.elite)) pl.elite = [];
  if (!pl.eliteLvl || typeof pl.eliteLvl !== 'object') pl.eliteLvl = {};
}
// ---- герои-пленники: ranger / necromancer — редкий дроп из NPC-крепостей (шанс 5%);
// dragonborn — секретный, тому, кто 5 раз нанёс боссу больше всех урона (bossTop).
// ---- ОТРЯДЫ: каждый найденный герой позволяет вести ещё один набег/штурм одновременно.
// Список маршей города — pl.pvpRaids = [{ target, end, hero }]; старый одиночный
// pl.pvpRaid (до этой механики) переносится в массив при первом обращении.
const SQUAD_MAX = 4;
function squadLimitOf(pl){ return Math.min(SQUAD_MAX, 1 + ((pl.heroes && pl.heroes.length) || 0)); }
function pvpRaidsOf(pl){
  if (!Array.isArray(pl.pvpRaids)){
    pl.pvpRaids = [];
    if (pl.pvpRaid){ pl.pvpRaids.push(pl.pvpRaid); delete pl.pvpRaid; }
  }
  return pl.pvpRaids;
}
const HERO_DROP_CHANCE = 0.05;
const HERO_CAPTIVES = ['ranger', 'necromancer'];
function heroNorm(pl){
  if (!Array.isArray(pl.heroes)) pl.heroes = [];
  pl.bossTop = pl.bossTop || 0;
}
const MERC_UNITS = {
  landsknecht:{ name:'Ландскнехт',            power:22, gold:120 },
  crossbow:   { name:'Наёмный арбалетчик',    power:20, gold:100 },
  condottiere:{ name:'Кондотьер',             power:30, gold:240 }
};
function specPowerOf(units){ let p = 0; for (const t in (units || {})){ const u = SPEC_UNITS[t]; if (u) p += (units[t] || 0) * u.power; } return p; }
// средний контр-множитель НАШИХ особых отрядов против состава врага:
// enemyShare — доли/силы стандартных типов (%), enemyUnits — особые отряды врага (кол-во)
function specVsMul(units, enemyShare, enemyUnits){
  const sh = {}; let tot = 0;
  for (const k of UNIT_KEYS){ const v = (enemyShare && enemyShare[k]) || 0; if (v > 0){ sh[k] = v; tot += v; } }
  if (enemyUnits) for (const t in enemyUnits){ const u = SPEC_UNITS[t]; if (!u) continue; const v = (enemyUnits[t] || 0) * u.power; if (v > 0){ sh[t] = v; tot += v; } }
  if (!(tot > 0)) return 1;
  let eff = 0, wsum = 0;
  for (const t in (units || {})){
    const u = SPEC_UNITS[t]; if (!u) continue;
    const w = (units[t] || 0) * u.power; if (!(w > 0)) continue;
    const row = SPEC_VS[t] || {};
    let m = 0;
    for (const j in sh){ const v = row[j] !== undefined ? row[j] : 1; m += (sh[j] / tot) * v; }
    eff += w * m; wsum += w;
  }
  return wsum > 0 ? eff / wsum : 1;
}
// наоборот: во сколько раз ВРАЖЕСКИЙ состав слабее против наших особых отрядов
// (обратные множители SPEC_VS: берсерк ×1.55 против конницы → конница ×0.65 против берсерка)
function specDefVs(units, enemyShare){
  const sh = {}; let tot = 0;
  for (const k of UNIT_KEYS){ const v = (enemyShare && enemyShare[k]) || 0; if (v > 0){ sh[k] = v; tot += v; } }
  if (!(tot > 0)) return 1;
  let eff = 0, wsum = 0;
  for (const t in (units || {})){
    const u = SPEC_UNITS[t]; if (!u) continue;
    const w = (units[t] || 0) * u.power; if (!(w > 0)) continue;
    const row = SPEC_VS[t] || {};
    let m = 0;
    for (const j in sh){ const v = row[j] !== undefined ? row[j] : 1; m += (sh[j] / tot) * (v > 0 ? 1 / v : 1); }
    eff += w * m; wsum += w;
  }
  return wsum > 0 ? eff / wsum : 1;
}
let NPC_STATE = {};
try { NPC_STATE = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'npcs.json'), 'utf8')) || {}; } catch(e){ NPC_STATE = {}; }
function saveNpcState(){ try { fs.mkdirSync(DATA_DIR, { recursive: true }); fs.writeFileSync(path.join(DATA_DIR, 'npcs.json'), JSON.stringify(NPC_STATE)); } catch(e){} }
// Эндгейм-крепости растут вместе с армией игрока: чем сильнее его войско,
// тем крепче защитники (×1 … ×2.6 при 110 000+ силы). Так «эндгейм» не становится
// прогулкой, когда армия разрастается.
function npcScale(pl){ return 1 + Math.min(1.0, Math.max(0, (pl && pl.armyPower) || 0) / 120000); }
// Гарнизон крепости растёт вместе с армией игрока: базовые HP/атака + доля от его силы.
// Подобрано по прогону осады (герой ~уровня армии, 20 требушетов): tier1 требует
// ~5–14% силы армии, tier2 ~13–33%, tier3 ~50–100% (Застава — только «всем войском»).
const NPC_GAR_HP_K  = { 1: 1.8, 2: 2.6, 3: 3.4 };
const NPC_GAR_ATK_K = { 1: 0.0008, 2: 0.0011, 3: 0.0016 };
function npcInfo(n, pl){
  const st = NPC_STATE[n.id] || {};
  const sc = pl ? npcScale(pl) : 1;
  const cdEff = process.env.GA_TEST ? 3000 : (n.cd || 6*3600000);   // на стенде крепости восстанавливаются быстро
  const readyAt = (st.clearedAt || 0) + cdEff;
  const el = eliteOfNpc(n.id);
  return { id:n.id, name:n.name, x:n.x, y:n.y, def:Math.round(n.def*sc), walls:Math.round(n.walls*sc), unit:n.unit, count:n.count, desc:n.desc, tier:n.tier || 1,
           share:n.share || { inf:50, mage:20, cav:30, treb:0 },
           elite: el ? { id: el.id, name: el.name, icon: el.icon, chance: el.chance, maxLvl: ELITE_MAX_LVL, upgradeChance: ELITE_UPGRADE_CHANCE } : null,
           ready: Date.now() >= readyAt, nextAt: Math.max(0, readyAt - Date.now()) };
}
function npcUnitsNorm(pl){ if (!pl.units || typeof pl.units !== 'object') pl.units = {}; }
// ЧЕРТЕЖИ секретных юнитов: за победу над NPC-крепостью с шансом 1–5% (тем выше, чем
// сильнее крепость) выпадает обрывок чертежа случайного секретного юнита. Собрав все
// части (BP_PARTS), игрок может бесплатно нанимать этих юнитов в лавке странствующего
// торговца по BP_HIRE_COUNT за раз — не больше BP_HIRES_PER_DAY наймов в сутки.
const BP_PARTS = 3;
const BP_HIRE_COUNT = 3;
const BP_HIRES_PER_DAY = 10;
function bpNorm(pl){
  if (!pl.bp || typeof pl.bp !== 'object') pl.bp = {};
  if (!pl.bpHires || typeof pl.bpHires !== 'object') pl.bpHires = { day: '', used: 0 };
}
function bpDropChance(def){
  // 2600 → 1%, 12000 → 5% (эндгейм-крепости щедрее)
  const t = Math.max(0, Math.min(1, (def - 2600) / 9400));
  return 0.01 + 0.04 * t;
}

function allyHeal(pl){
  if (!pl || !pl.alliance) return false;
  if (alliances[keyOf(pl.alliance)]) return false;
  pl.alliance = null;
  return true;
}
function allyPerksOf(name){
  const out = {};
  for (const k in ALLY_PERKS) out[k] = allyPerk(name, k);
  return out;
}
// прогресс по всем умениям: { lvl, prog, need }
function allyProgressOf(name){
  const al = name ? alliances[keyOf(name)] : null;
  const out = {};
  for (const k in ALLY_PERKS){
    const st = perkState(al, k);
    const need = st.lvl >= ALLY_PERK_MAX ? 0 : allyPerkNeed(st.lvl);
    out[k] = { lvl: st.lvl, prog: need ? Math.min(st.prog, need) : 0, need: need };
  }
  return out;
}
function allyBonus(name, perk){ return allyPerk(name, perk) * ((ALLY_PERKS[perk] && ALLY_PERKS[perk].per) || 0); }
// цена ОДНОГО вложения при текущем уровне умения lvl (0…9): растёт с уровнем
function allyContributionCost(lvl, pay){
  const L = clampInt(lvl, 0, ALLY_PERK_MAX - 1);
  if (pay === 'gems') return 1 + Math.floor(L / 3);           // 1…4 💎
  if (pay === 'ducats') return 1 + (L >= 5 ? 1 : 0);          // 1 🪙 до ур.5, дальше 2 🪙
  return { wood: 12 + 2*L, stone: 12 + 2*L, food: 8 + L, gold: 6 + L };
}
// сколько вложений осталось до максимального уровня
function allyRemainingContribs(al, perk){
  const st = perkState(al, perk);
  let rem = 0;
  for (let L = st.lvl; L < ALLY_PERK_MAX; L++){
    rem += allyPerkNeed(L) - (L === st.lvl ? Math.min(st.prog, allyPerkNeed(L)) : 0);
  }
  return rem;
}
// расстояние и время похода между двумя записями игроков (с учётом умения «Скорость похода»)
function worldDist(a, b){
  const dx = (Number(a && a.x) || 0) - (Number(b && b.x) || 0), dy = (Number(a && a.y) || 0) - (Number(b && b.y) || 0);
  return Math.max(1, Math.round(Math.sqrt(dx * dx + dy * dy)));
}
function marchInfo(from, to){
  const cells = worldDist(from, to);
  const cut = Math.min(0.6, allyBonus(from && from.alliance, 'march'));
  const ms = Math.max(process.env.GA_TEST ? 300 : 2000, Math.round(cells * MARCH_SEC_PER_CELL * 1000 * (1 - cut)));
  return { cells: cells, ms: ms, mins: Math.max(0.1, Math.round(ms / 6000) / 10) };
}
const REINF_TRAVEL = process.env.GA_TEST ? 3000 : 60000;  // фолбэк, если у городов нет координат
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
        def.reinf.push({ from: pl.city, key: k, power: pl.reinfOut.power, hero: !!pl.reinfOut.hero, armyP: pl.reinfOut.armyP || null, expire: now + REINF_HOLD });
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
    if (pl.incoming && pl.incoming.claimed && now > (pl.incoming.claimedAt || pl.incoming.end) + 30*60000) delete pl.incoming;
    if (pl.pvpRaid && now > pl.pvpRaid.end + 10*60000) delete pl.pvpRaid;
    if (Array.isArray(pl.pvpRaids)) pl.pvpRaids = pl.pvpRaids.filter(r => r && now <= (r.end || 0) + 10*60000);
    if (pl.reinf) pl.reinf = pl.reinf.filter(r => (r.expire || 0) > now);
  });
}
// полная оборона цели: собственная армия + подкрепления союзников
function defPowerOf(def, now){
  const base = def.armyPower || 0;
  const reinf = (def.reinf || []).filter(r => (r.expire || 0) > now).reduce((s, r) => s + (r.power || 0), 0);
  return Math.round(base + reinf);
}
// ============================================================
// БАЛАНС ВОЙСК: «камень-ножницы-бумага» (зеркало клиентского UNIT_VS).
// Сила стороны умножается на средний контр-множитель против СОСТАВА врага:
//   пехота бьёт конницу, но слаба против лучников;
//   лучники бьют пехоту, но слабы против конницы;
//   конница бьёт лучников и требушеты, но слаба против пехоты;
//   требушеты сильны против пехоты и стен, но слабы против конницы и лучников.
// Состав передаёт клиент в sync полем armyP: {inf,mage,cav,treb} — сила отрядов по типам.
// ============================================================
const UNIT_KEYS = ['inf', 'mage', 'cav', 'treb'];
const UNIT_VS = {
  inf:  { inf: 1.00, mage: 0.75, cav: 1.35, treb: 1.00 },
  mage: { inf: 1.35, mage: 1.00, cav: 0.70, treb: 1.10 },
  cav:  { inf: 0.70, mage: 1.35, cav: 1.00, treb: 1.40 },
  treb: { inf: 1.00, mage: 0.90, cav: 0.60, treb: 1.00 }
};
function normArmyP(a){
  const out = {};
  for (const k of UNIT_KEYS) out[k] = clampInt(a && a[k], 0, 1e9);
  return out;
}
function armyPSum(a){ let s = 0; for (const k of UNIT_KEYS) s += (a && a[k]) || 0; return s; }

// ---------- армия: состав и ранги проверяет сервер (зеркало клиентских UNITS/RANKS) ----------
const UNIT_SRV = { inf: { power: 14 }, mage: { power: 14 }, cav: { power: 14 }, treb: { power: 16 } };
const UNIT_RANK_MAX = 10;          // RANKS[u].length = 10 у всех типов
function townLvlOf(pl, type){
  let m = 0;
  try {
    const cells = pl && pl.town && pl.town.cells;
    if (cells) for (const k in cells){ const c = cells[k]; if (c && c.type === type) m = Math.max(m, clampInt(c.level, 1, 30)); }
  } catch(e){}
  return m;
}
function townSumOf(pl, type){
  let sum = 0;
  try {
    const cells = pl && pl.town && pl.town.cells;
    if (cells) for (const k in cells){ const c = cells[k]; if (c && c.type === type) sum += clampInt(c.level, 0, 30); }
  } catch(e){}
  return sum;
}
// Предел войска: 5 + дома×5 + казармы×6 + до 20 за талант «Обоз» (клиентская формула).
function armyCapOf(pl){
  if (!(pl && pl.town && pl.town.cells && Object.keys(pl.town.cells).length)) return 60;
  return 5 + townSumOf(pl, 'house') * 5 + townSumOf(pl, 'barracks') * 6 + 20;
}
function unitPowSrv(k, rank){ return Math.round(UNIT_SRV[k].power * (1 + 0.12 * (Math.max(1, rank) - 1))); }

// ---------- ГЕРОЙ: серверная модель и формулы (зеркало клиентских rules.gd/hero.gd) ----------
const HERO_CLASSES_SRV = {
  tank: { hp: 1.60, def: 0.60, atk: 0.75 }, warrior: { hp: 1.00, def: 0.85, atk: 1.30 },
  mage: { hp: 0.92, def: 0.98, atk: 1.60 }, archer: { hp: 1.03, def: 0.84, atk: 1.28 },
  paladin: { hp: 1.35, def: 0.72, atk: 1.10 }, ranger: { hp: 0.95, def: 0.88, atk: 1.25 },
  necromancer: { hp: 0.80, def: 1.05, atk: 1.55 }, dragonborn: { hp: 1.20, def: 0.75, atk: 1.45 }
};
// Элитные артефакты (снаряжение героя) и наборы — зеркало rules.gd ELITE / ELITE_SETS.
const ELITE_SRV = {
  el_axe:     { atk: 45, army: 0.05 }, el_halberd: { atk: 55, hp: 60 },
  el_horn:    { atk: 25, loot: 0.2, army: 0.05 }, el_tome: { atk: 45, loot: 0.25 },
  el_helm:    { hp: 200, defMul: 0.85, army: 0.05 }, el_heart: { atk: 70, hp: 160, army: 0.1 },
  bs_crown:   { atk: 60, hp: 250, defMul: 0.85, army: 0.12 }, bs_scepter: { atk: 90, loot: 0.3, army: 0.08 },
  bs_heart:   { hp: 400, loot: 0.15, army: 0.15 }
};
const ELITE_SETS_SRV = [
  { items: ['el_axe', 'el_helm'], army: 0.08, heroAtk: 0.10 },
  { items: ['el_tome', 'el_heart'], loot: 0.25, heroAtk: 0.15 },
  { items: ['el_halberd', 'el_horn', 'el_helm', 'el_heart'], army: 0.15, heroAtk: 0.20, loot: 0.10 }
];
const ELITE_SLOT_MAX_LVL = 5;
function eliteItemSrv(id, lvl){
  const b = ELITE_SRV[id];
  if (!b) return null;
  const lv = clampInt(lvl, 1, ELITE_SLOT_MAX_LVL), k = 1 + 0.25 * (lv - 1);
  return {
    atk: Math.round((b.atk || 0) * k), hp: Math.round((b.hp || 0) * k),
    loot: Math.round((b.loot || 0) * k * 100) / 100, army: Math.round((b.army || 0) * k * 100) / 100,
    defMul: b.defMul === undefined ? 1.0 : b.defMul
  };
}
function eliteSetsActiveSrv(equip){
  const out = { army: 0, heroAtk: 0, loot: 0 };
  const worn = {};
  for (const sl in equip) if (equip[sl]) worn[String(equip[sl])] = true;
  for (const st of ELITE_SETS_SRV){
    let ok = true;
    for (const it of st.items) if (!worn[it]) { ok = false; break; }
    if (ok){ out.army += st.army || 0; out.heroAtk += st.heroAtk || 0; out.loot += st.loot || 0; }
  }
  return out;
}
// Суммарные бонусы надетого (только реально добытые артефакты и их серверные уровни)
function equipTotalsSrv(pl){
  const out = { atk: 0, hp: 0, loot: 0.0, army_mul: 1.0, def_mul: 1.0, set_atk_mul: 1.0 };
  const eq = (pl.hero && pl.hero.equip) || {};
  eliteNorm(pl);
  for (const slot of ['weapon', 'helm', 'armor', 'amulet', 'ring']){
    const id = eq[slot];
    if (!id || !ELITE_SRV[id]) continue;
    if (pl.elite.indexOf(id) < 0) continue;         // предметом не владеет — не считается
    const it = eliteItemSrv(id, pl.eliteLvl[id] || 1);
    if (!it) continue;
    out.atk += it.atk; out.hp += it.hp; out.loot += it.loot;
    out.army_mul *= (1 + it.army); out.def_mul *= it.defMul;
  }
  const sets = eliteSetsActiveSrv(eq);
  out.army_mul *= (1 + sets.army);
  out.set_atk_mul = 1.0 + sets.heroAtk;
  out.loot += sets.loot;
  return out;
}
function allyBonusSrv(pl, perk){
  if (!pl || !pl.alliance) return 0;
  const P = ALLY_PERKS[perk];
  if (!P) return 0;
  return allyPerk(pl.alliance, perk) * P.per;
}
const HERO_TALENTS = ['wood','stone','food','gold','army','build','ram','tower','cap','loot'];
const HERO_MAX_LVL = 100, HERO_LEGACY_MAX = 100, HERO_TALENT_MAX = 10, HERO_ART_MAX = 40, HERO_POT_MAX = 50;
function heroXpNeed(lvl){ return 55 + lvl * 45; }
function heroBaseHp(lvl){ return 100 + 20 * (lvl - 1); }
function heroBaseAtk(lvl){ return 14 + 4 * (lvl - 1); }
function heroInit(pl){
  if (!pl.hero || typeof pl.hero !== 'object') pl.hero = {};
  const h = pl.hero;
  h.lvl = clampInt(h.lvl || 1, 1, HERO_MAX_LVL);
  h.xp = clampInt(h.xp, 0, 1e6);
  h.cls = (typeof h.cls === 'string' && HERO_CLASSES_SRV[h.cls]) ? h.cls : null;
  h.sp = clampInt(h.sp, 0, h.lvl);
  h.legacy = clampInt(h.legacy, 0, Math.max(0, Math.min(HERO_LEGACY_MAX, h.lvl - 99)));
  h.artifacts = clampInt(h.artifacts, 0, HERO_ART_MAX);
  h.potions = clampInt(h.potions, 0, HERO_POT_MAX);
  if (!h.stats || typeof h.stats !== 'object') h.stats = {};
  for (const k of ['hp', 'atk', 'def', 'crit', 'critdmg']) h.stats[k] = clampInt(h.stats[k], 0, 100);
  let spSum = 0;
  for (const k of ['hp', 'atk', 'def', 'crit', 'critdmg']) spSum += h.stats[k];
  if (spSum > 2 * h.lvl) {   // очков характеристик не больше, чем даёт уровень
    for (const k of ['hp', 'atk', 'def', 'crit', 'critdmg']) h.stats[k] = Math.min(h.stats[k], 2 * h.lvl);
  }
  if (!h.tal || typeof h.tal !== 'object') h.tal = {};
  const tal = {};
  let talSum = 0;
  for (const id of HERO_TALENTS) { tal[id] = clampInt(h.tal[id], 0, HERO_TALENT_MAX); talSum += tal[id]; }
  if (talSum > 2 * h.lvl) {   // талантов не больше, чем даёт уровень
    for (const id of HERO_TALENTS) tal[id] = Math.min(tal[id], 2 * h.lvl);
  }
  h.tal = tal;
  if (!h.equip || typeof h.equip !== 'object') h.equip = {};
  for (const slot of ['weapon','armor','amulet','ring','helm','boots','shield','cloak']) {
    const v = h.equip[slot];
    h.equip[slot] = (typeof v === 'string' && v) ? v.slice(0, 24) : null;
  }
  h.hp = clampInt(h.hp, 0, 1000000);
  if (!h.skills || typeof h.skills !== 'object') h.skills = {};
  const sk = {}; let skSum = 0;
  for (const id in SKILL_IDS_SRV) { sk[id] = clampInt(h.skills[id], 0, 3); skSum += sk[id]; }
  if (skSum > 3 * h.lvl) for (const id in sk) sk[id] = Math.min(sk[id], 3);   // не больше 3 очков на умение, суммарно ограничено уровнем ниже
  h.skills = sk;
  if (!h.ultLvl || typeof h.ultLvl !== 'object') h.ultLvl = {};
  const ul = {};
  for (const c in HERO_CLASSES_SRV) ul[c] = clampInt(h.ultLvl[c], 0, 3);
  h.ultLvl = ul;
  if (!h.orders || typeof h.orders !== 'object') h.orders = {};
  const od = {};
  for (const id of ORDERS_SRV) od[id] = clampInt(h.orders[id], 0, 3);
  h.orders = od;
  return h;
}
// Статы героя: база уровня + наследие + очки характеристик × класс, затем снаряжение/наборы/альянс.
function heroStatsOf(pl){
  const h = heroInit(pl);
  const eq = equipTotalsSrv(pl);
  const allyDef = 1 + allyBonusSrv(pl, 'heroDef');
  const allyAtk = 1 + allyBonusSrv(pl, 'heroAtk');
  if (!h.cls){
    const hp0 = Math.round((heroBaseHp(h.lvl) + eq.hp) * allyDef);
    const a0 = Math.round(((heroBaseAtk(h.lvl) + h.lvl * 3 + h.legacy * 3) + eq.atk) * eq.set_atk_mul * allyAtk);
    return { maxhp: hp0, atk: a0, defMul: eq.def_mul };
  }
  const c = HERO_CLASSES_SRV[h.cls];
  const hp = Math.round((Math.round((heroBaseHp(h.lvl) + h.legacy * 25) * c.hp * (1 + 0.06 * h.stats.hp)) + eq.hp) * allyDef);
  const a = Math.round((Math.round((heroBaseAtk(h.lvl) + h.lvl * 3 + h.legacy * 3) * c.atk * (1 + 0.06 * h.stats.atk)) + eq.atk) * eq.set_atk_mul * allyAtk);
  const dm = Math.round(c.def * eq.def_mul * (1 - 0.03 * h.stats.def) * 1000) / 1000;
  return { maxhp: hp, atk: a, defMul: dm };
}


// ==================== ПОДЗЕМЕЛЬЕ: серверный бой (порт hero.gd/rules.gd) ====================
const MON_SRV = [
  { n: 'Гоблин-разбойник', hp: 40, atk: 8 }, { n: 'Лесной паук', hp: 55, atk: 12 },
  { n: 'Орк-берсерк', hp: 80, atk: 18 }, { n: 'Нежить-рыцарь', hp: 110, atk: 24 },
  { n: 'Тролль-владыка', hp: 160, atk: 28 }, { n: 'Дракон пепла', hp: 260, atk: 40 },
  { n: 'Костяной дракон', hp: 260, atk: 40, kHp: 0.90, kAtk: 1.12 },
  { n: 'Демон бездны', hp: 260, atk: 40, kHp: 1.10, kAtk: 0.92 },
  { n: 'Владыка пепла', hp: 260, atk: 40, kHp: 0.85, kAtk: 1.20 },
  { n: 'Ледяной исполин', hp: 260, atk: 40, kHp: 1.25, kAtk: 0.85 },
  { n: 'Тень короля', hp: 260, atk: 40, kHp: 0.95, kAtk: 1.15 },
  { n: 'Хранитель Бездны', hp: 260, atk: 40, kHp: 1.30, kAtk: 1.05 }
];
function monsterIdxSrv(f){ f = Math.max(1, f); if (f <= 6) return f - 1; return 5 + Math.min(6, Math.ceil((f - 6) / 10)); }
function makeEnemySrv(floor, stage){
  const base = MON_SRV[monsterIdxSrv(floor)], anchorM = MON_SRV[5];
  const mult = 1 + Math.max(0, floor - 6) * 0.25 + (stage - 1) * 0.25;
  const isBoss = floor % 5 === 0 && stage === 3;
  const hpMul = mult * (isBoss ? 1.6 : 1.0), atkMul = mult * (isBoss ? 1.15 : 1.0);
  const bhp = floor <= 6 ? base.hp : anchorM.hp * (base.kHp || 1.0);
  const batk = floor <= 6 ? base.atk : anchorM.atk * (base.kAtk || 1.0);
  const nm = base.n + (isBoss ? ' ⚠ БОСС' : (stage === 3 ? ' — Вожак' : ''));
  return { n: nm, maxhp: Math.round(bhp * hpMul), hp: Math.round(bhp * hpMul), atk: Math.round(batk * atkMul), frozen: 0 };
}
function floorRewardSrv(floor, lootMul){
  lootMul = lootMul || 1.0;
  const isBoss = floor % 5 === 0, bm = isBoss ? 3 : 1;
  return { xp: (40 + floor * 26) * (isBoss ? 2 : 1), gold: Math.round((50 + floor * 25) * lootMul * bm),
    food: Math.round((30 + floor * 15) * lootMul * bm), gems: (1 + Math.trunc(floor / 3)) * (isBoss ? 3 : 1), is_boss: isBoss };
}
const SKILLS_SRV = {
  tank: [{ id: 'wall', cd: 3, per: 0.08, type: 'def' }, { id: 'ram', cd: 4, mul: 1.6, per: 0.3, stun: 1 }],
  warrior: [{ id: 'slash', cd: 3, mul: 2.4, per: 0.35 }, { id: 'rage', cd: 5, per: 0.12, type: 'buff' }],
  mage: [{ id: 'fireball', cd: 3, mul: 2.8, per: 0.35 }, { id: 'ice', cd: 4, mul: 1.6, per: 0.3, freeze: 1 }],
  archer: [{ id: 'volley', cd: 3, mul: 1.4, hits: 2, per: 0.2 }, { id: 'aim', cd: 4, mul: 1.8, per: 0.25, crit: 0.4 }],
  paladin: [{ id: 'smite', cd: 3, mul: 1.9, per: 0.3, stun: 1 }, { id: 'aegis', cd: 4, per: 0.08, type: 'def' }],
  ranger: [{ id: 'rvolley', cd: 3, mul: 1.3, hits: 3, per: 0.18 }, { id: 'rsnipe', cd: 4, mul: 1.9, per: 0.25, crit: 0.5 }],
  necromancer: [{ id: 'plague', cd: 3, mul: 2.9, per: 0.35 }, { id: 'drain', cd: 4, mul: 1.8, per: 0.3, freeze: 1 }],
  dragonborn: [{ id: 'breath', cd: 3, mul: 2.8, per: 0.35 }, { id: 'claw', cd: 4, mul: 2.4, per: 0.4, stun: 1 }]
};
const SKILL_IDS_SRV = (() => { const o = {}; for (const c in SKILLS_SRV) for (const s of SKILLS_SRV[c]) o[s.id] = 1; return o; })();
const ORDERS_SRV = ['warcry', 'shield', 'second'];
const ORDER_WARCRY = l => 1.25 + 0.15 * l;
const ORDER_SHIELD = l => 1.0 - Math.min(0.85, 0.15 + 0.15 * l);

// Детерминированный ГПСЧ сессии (mulberry32), состояние — в pl.dungeonRun.rngState
function rngNext(D){
  D.rngState = (D.rngState + 0x6D2B79F5) | 0;
  let t = D.rngState;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}
function rollSrv(D, lo, hi){ return lo + rngNext(D) * (hi - lo); }
function heroHpSrv(pl){
  const h = heroInit(pl), mx = heroStatsOf(pl).maxhp;
  if (!(h.hp > 0)) h.hp = mx;
  h.hp = Math.min(mx, h.hp);
  return h.hp;
}
function heroCritChanceSrv(pl){ return 0.05 + 0.02 * heroInit(pl).stats.crit; }
function heroCritMulSrv(pl){ return 1.5 + 0.15 * heroInit(pl).stats.critdmg; }
function heroAtkBattle(pl, D){
  let a = heroStatsOf(pl).atk;
  if ((D.rage_turns || 0) > 0) a *= D.rage_mul;
  if ((D.warcry_turns || 0) > 0) a *= D.warcry_mul;
  return Math.round(a);
}
function dungeonEnemyTurn(pl, D, lines){
  if ((D.hero.skill_cd || 0) > 0) D.hero.skill_cd -= 1;
  for (const k in D.hero.cds) if (D.hero.cds[k] > 0) D.hero.cds[k] -= 1;
  if ((D.rage_turns || 0) > 0){ D.rage_turns -= 1; if (D.rage_turns === 0) D.rage_mul = 0; }
  const en = D.enemy;
  if ((en.frozen || 0) > 0){ en.frozen -= 1; lines.push('❄ ' + en.n + ' скован льдом — пропускает ход.'); return; }
  const infRed = ((pl.army && pl.army.inf) || 0) > 0 ? 0.85 : 1.0;
  let eDmg = Math.round(en.atk * rollSrv(D, 0.8, 1.2) * (D.dmg_mul || 1.0) * infRed);
  eDmg = Math.round(eDmg * heroStatsOf(pl).defMul);
  if ((D.hero.shield_turns || 0) > 0){
    eDmg = Math.round(eDmg * D.hero.shield); D.hero.shield_turns -= 1;
    lines.push('🛡 Щит гасит удар!');
  }
  if ((D.oshield_turns || 0) > 0){
    eDmg = Math.round(eDmg * D.oshield_mul); D.oshield_turns -= 1;
    lines.push('🛡 Щит веры смягчает удар.');
  }
  D.hero.hp -= eDmg;
  D.ult = Math.min(100, (D.ult || 0) + 9);
  lines.push('💢 ' + en.n + ' отвечает: ' + eDmg + ' урона.');
}
function dungeonHeroDied(pl, D, res, lines){
  D.hero.hp = 0; D.over = true; D.result = 'dead'; res.result = 'dead';
  heroInit(pl).hp = 1;
  lines.push('💀 Герой пал в подземелье ур. ' + D.floor);
  return res;
}
function dungeonAddXpSrv(pl, n){
  const h = heroInit(pl), ups = [];
  h.xp += Math.max(0, n | 0);
  while (h.lvl < HERO_MAX_LVL && h.xp >= heroXpNeed(h.lvl)){
    h.xp -= heroXpNeed(h.lvl); h.lvl += 1; h.sp += 1; ups.push(h.lvl);
  }
  if (h.lvl >= HERO_MAX_LVL){
    const need = heroXpNeed(HERO_MAX_LVL), lg = Math.floor(h.xp / need);
    if (lg > 0){ h.legacy = Math.min(HERO_LEGACY_MAX, (h.legacy || 0) + lg); h.xp -= lg * need; }
  }
  if (ups.length) { h.hp = heroStatsOf(pl).maxhp; pl.heroLvl = Math.max(pl.heroLvl || 1, h.lvl); }
  return ups;
}
function dungeonEnemyDown(pl, D, res, lines){
  res.killed = true;
  if (D.stage < D.stages){
    D.stage += 1;
    const mx = heroStatsOf(pl).maxhp, h = heroInit(pl);
    h.hp = Math.min(mx, (D.hero.hp || 0) + Math.round(mx * 0.25));
    D.hero.hp = h.hp;
    D.enemy = makeEnemySrv(D.floor, D.stage);
    D.ord = { warcry: 1, shield: 1, second: 1 };
    lines.push('Следующий враг: ' + D.enemy.n + ' (' + D.enemy.hp + ' HP)');
    res.result = 'stage';
    return res;
  }
  // этаж пройден: награды
  const fl = D.floor, h = heroInit(pl), mx = heroStatsOf(pl).maxhp;
  const reward = floorRewardSrv(fl, 1.0);
  h.hp = Math.min(mx, Math.round((D.hero.hp || 0) * 0.6 + mx * 0.25));
  D.hero.hp = h.hp;
  // золото/еда — в городскую казну (с потолком), кристаллы и опыт — герою
  const t = cityTick(pl, Date.now());
  t.res.gold = Math.min(cityCap(t, 'gold', pl), (t.res.gold || 0) + reward.gold);
  t.res.food = Math.min(cityCap(t, 'food', pl), (t.res.food || 0) + reward.food);
  pl.gold = Math.floor(t.res.gold || 0); pl.food = Math.floor(t.res.food || 0);
  pl.gems = clampInt((pl.gems || 0) + reward.gems, 0, 1e8);
  const ups = dungeonAddXpSrv(pl, reward.xp);
  if (ups.length) reward.levels = ups;
  if ((reward.is_boss || rollSrv(D, 0, 1) < 0.45) && (h.artifacts || 0) < 10){ h.artifacts = (h.artifacts || 0) + 1; reward.artifact = true; }
  else reward.artifact = false;
  if (rollSrv(D, 0, 1) < 0.6){ h.potions = Math.min(HERO_POT_MAX, (h.potions || 0) + 1); reward.potion = true; }
  else reward.potion = false;
  if (fl >= (pl.dungeon || 1)){ pl.dungeon = fl + 1; pl.dungeonAt = Date.now(); }
  D.over = true; D.result = 'floor'; res.result = 'floor'; res.reward = reward;
  return res;
}
// Один ход героя. action: '' — обычная атака, id умения, '__ult', '__order:<id>', '__potion'
function dungeonAct(pl, D, action){
  const lines = [], res = { lines: lines, result: 'ongoing', reward: {}, killed: false };
  const h = heroInit(pl);
  if (D.over){ res.result = D.result || 'ongoing'; return res; }
  if (action === '__order:warcry' || action === '__order:shield' || action === '__order:second')
    return dungeonOrder(pl, D, action.slice(8), res, lines);
  if (action === '__potion') return dungeonPotion(pl, D, res, lines);
  if (action === '__ult') return dungeonUlt(pl, D, res, lines);
  const cid = h.cls, skList = SKILLS_SRV[cid] || [];
  let skill = null, skillLvl = 1;
  if (action){
    skill = skList.find(x => x.id === action) || null;
    if (!skill){ lines.push('Нет такого умения'); return res; }
    skillLvl = clampInt(h.skills[action] || 0, 0, 3);
    if (skillLvl <= 0){ lines.push('Умение ещё не изучено — вкладка «Герой»'); return res; }
    if ((D.hero.cds[action] || 0) > 0){ lines.push('«' + action + '» ещё перезаряжается (' + D.hero.cds[action] + ')'); return res; }
  }
  const atk = heroAtkBattle(pl, D), tgt = D.enemy;
  const hits = skill && skill.hits ? skill.hits : 1;
  const isDef = skill && skill.type === 'def';
  let total = 0;
  if (!isDef){
    let anyCrit = false;
    for (let i = 0; i < hits; i++){
      const base = skill ? (skill.mul + (skill.per || 0) * (skillLvl - 1)) : 1.0;
      let dmg = Math.round(atk * base * rollSrv(D, 0.75, 1.25));
      let crit = false;
      if (skill && skill.crit && rollSrv(D, 0, 1) < skill.crit){ dmg = Math.round(dmg * 2.0); crit = true; }
      else if (rollSrv(D, 0, 1) < heroCritChanceSrv(pl)){ dmg = Math.round(dmg * heroCritMulSrv(pl)); crit = true; }
      if (crit) anyCrit = true;
      tgt.hp -= dmg; total += dmg;
      if (hits > 1) lines.push('⚔ удар ' + (i + 1) + ' — ' + dmg + ' урона' + (crit ? ' 💥КРИТ!' : ''));
    }
    lines.push(hits > 1 ? ('⚔ Всего ' + total + ' урона.') : ('⚔ ' + (skill ? action : 'Герой наносит мощный удар') + ': ' + total + ' урона' + (anyCrit ? ' 💥КРИТ!' : '')));
  } else {
    lines.push('🛡 Защитная стойка.');
  }
  if (skill){
    D.hero.cds[skill.id] = skill.cd;
    if (skill.freeze){ tgt.frozen = (tgt.frozen || 0) + 1; lines.push('❄ ' + tgt.n + ' заморожен — пропустит ответный ход!'); }
    if (skill.stun){ tgt.frozen = (tgt.frozen || 0) + 1; lines.push('💫 ' + tgt.n + ' оглушён — пропустит ответный ход!'); }
    if (skill.type === 'buff'){ D.rage_mul = 1.5 + (skill.per || 0) * (skillLvl - 1); D.rage_turns = 2; lines.push('🩸 Ярость! Обычные удары усилены на 2 хода.'); }
    if (skill.type === 'def'){ D.hero.shield = Math.max(0.1, 0.35 - (skill.per || 0) * (skillLvl - 1)); D.hero.shield_turns = 1; lines.push('🛡 Щит поднят: следующий удар врага ослаблен.'); }
    if (skill.id === 'aegis'){
      const healA = Math.round(heroStatsOf(pl).maxhp * (0.10 + 0.04 * (skillLvl - 1)));
      D.hero.hp = Math.min(heroStatsOf(pl).maxhp, D.hero.hp + healA);
      lines.push('💚 Эгида: +' + healA + ' HP');
    }
  } else D.hero.skill_cd = 2;
  if ((D.warcry_turns || 0) > 0) D.warcry_turns -= 1;
  const oldUlt = D.ult || 0;
  D.ult = Math.min(100, oldUlt + (skill ? 14 : 22));
  if (D.ult >= 100 && oldUlt < 100) lines.push('⚡ УЛЬТА ЗАРЯЖЕНА — жми!');
  if (tgt.hp <= 0){ lines.push('☠ ' + tgt.n + ' побеждён!'); return dungeonEnemyDown(pl, D, res, lines); }
  dungeonEnemyTurn(pl, D, lines);
  if (D.hero.hp <= 0) return dungeonHeroDied(pl, D, res, lines);
  return res;
}
function dungeonOrder(pl, D, id, res, lines){
  const h = heroInit(pl), lv = clampInt((h.orders || {})[id] || 0, 0, 3);
  if (lv <= 0){ lines.push('Этот приказ ещё не изучен — вкладка «Герой»'); return res; }
  if ((D.ord[id] || 0) <= 0){ lines.push('Приказ «' + id + '» уже использован в этом бою'); return res; }
  D.ord[id] = 0;
  if (id === 'warcry'){ D.warcry_turns = 2; D.warcry_mul = ORDER_WARCRY(lv); lines.push('📣 Боевой клич! Герой бьёт сильнее — 2 удара.'); }
  else if (id === 'shield'){ D.oshield_turns = 2; D.oshield_mul = ORDER_SHIELD(lv); lines.push('🛡 Щит веры: входящий урон ниже — 2 хода.'); }
  else {
    const heal = Math.round(heroStatsOf(pl).maxhp * (0.15 + 0.10 * lv));
    D.hero.hp = Math.min(heroStatsOf(pl).maxhp, D.hero.hp + heal);
    h.hp = D.hero.hp;
    lines.push('💚 Второе дыхание: +' + heal + ' HP.');
  }
  dungeonEnemyTurn(pl, D, lines);
  if (D.hero.hp <= 0) return dungeonHeroDied(pl, D, res, lines);
  return res;
}
function dungeonPotion(pl, D, res, lines){
  const h = heroInit(pl), mx = heroStatsOf(pl).maxhp;
  if ((h.potions || 0) <= 0){ lines.push('Зелья закончились'); return res; }
  h.potions -= 1;
  const heal = Math.round(mx * 0.4);
  D.hero.hp = Math.min(mx, D.hero.hp + heal);
  lines.push('🧪 Зелье выпито: +' + heal + ' HP');
  return res;
}
function dungeonUlt(pl, D, res, lines){
  const h = heroInit(pl), cid = h.cls, lv = clampInt((h.ultLvl || {})[cid] || 0, 0, 3);
  if (lv <= 0){ lines.push('Ульта ещё не изучена — смотрите вкладку «Герой»'); return res; }
  if ((D.ult || 0) < 100){ lines.push('⚡ Ульта заряжена на ' + Math.trunc(D.ult || 0) + '% — продолжайте бой'); return res; }
  D.ult = 0;
  const atk = heroAtkBattle(pl, D), b = lv - 1, tgt = D.enemy, mx = heroStatsOf(pl).maxhp;
  if (cid === 'tank'){
    D.hero.shield = 1.0 - (0.35 + b * 0.10); D.hero.shield_turns = 3;
    const heal = Math.round(mx * (0.15 + b * 0.05)); D.hero.hp = Math.min(mx, D.hero.hp + heal);
    lines.push('🛡 БАСТИОН! Щит на 3 хода, герой восстановил ' + heal + ' HP');
  } else if (cid === 'warrior'){
    const d1 = Math.round(atk * (2.4 + b * 0.6) * rollSrv(D, 0.85, 1.15)); tgt.hp -= d1; tgt.frozen = (tgt.frozen || 0) + 1;
    lines.push('⚡ РАСКОЛ ЩИТА! ' + d1 + ' урона, враг оглушён');
  } else if (cid === 'mage'){
    const d2 = Math.round(atk * (2.8 + b * 0.7) * rollSrv(D, 0.85, 1.15)); tgt.hp -= d2;
    lines.push('☄ МЕТЕОР! ' + d2 + ' урона');
  } else if (cid === 'archer' || cid === 'ranger'){
    const n = (cid === 'archer' ? 4 : 3) + b * 2, k = cid === 'archer' ? 0.75 : 0.8;
    let total = 0;
    for (let i = 0; i < n; i++){ const d3 = Math.round(atk * k * rollSrv(D, 0.85, 1.15)); tgt.hp -= d3; total += d3; }
    lines.push('🏹 ГРАД СТРЕЛ! ' + n + ' стрел, всего ' + total + ' урона');
  } else if (cid === 'paladin'){
    D.hero.shield = 1.0 - (0.30 + b * 0.10); D.hero.shield_turns = 2;
    const heal2 = Math.round(mx * (0.25 + b * 0.08)); D.hero.hp = Math.min(mx, D.hero.hp + heal2);
    lines.push('✨ БЛАГОСЛОВЕНИЕ! Щит на 2 хода, герой восстановил ' + heal2 + ' HP');
  } else if (cid === 'necromancer'){
    const d5 = Math.round(atk * (2.4 + b * 0.6) * rollSrv(D, 0.85, 1.15)); tgt.hp -= d5;
    const nh = Math.round(d5 * 0.2); D.hero.hp = Math.min(mx, D.hero.hp + nh);
    lines.push('💀 АРМИЯ МЁРТВЫХ! ' + d5 + ' урона, герой впитал ' + nh + ' HP');
  } else {
    const d6 = Math.round(atk * (3.0 + b * 0.8) * rollSrv(D, 0.85, 1.15)); tgt.hp -= d6;
    lines.push('🐲 ПЛАМЯ ДРАКОНА! ' + d6 + ' урона');
  }
  if (tgt.hp <= 0){ lines.push('☠ ' + tgt.n + ' побеждён!'); return dungeonEnemyDown(pl, D, res, lines); }
  dungeonEnemyTurn(pl, D, lines);
  if (D.hero.hp <= 0) return dungeonHeroDied(pl, D, res, lines);
  return res;
}
function dungeonStateView(pl, D){
  const h = heroInit(pl), mx = heroStatsOf(pl).maxhp;
  return { floor: D.floor, stage: D.stage, stages: D.stages,
    hero: { hp: Math.max(0, D.hero.hp), maxhp: mx, skill_cd: D.hero.skill_cd || 0, cds: D.hero.cds, shield: D.hero.shield, shield_turns: D.hero.shield_turns || 0 },
    enemy: D.enemy, ult: D.ult || 0, rage_turns: D.rage_turns || 0, rage_mul: D.rage_mul || 0,
    ord: D.ord, warcry_turns: D.warcry_turns || 0, warcry_mul: D.warcry_mul || 1.0,
    oshield_turns: D.oshield_turns || 0, oshield_mul: D.oshield_mul || 1.0,
    atk_mul: D.atk_mul || 1.0, dmg_mul: D.dmg_mul || 1.0,
    over: !!D.over, result: D.result || '', potions: h.potions || 0 };
}
const UNIT_COST_SRV = {
  inf: { gold: 10, food: 5 }, mage: { gold: 40, food: 15 },
  cav: { gold: 45, food: 18 }, treb: { gold: 50, wood: 60, stone: 60 }
};
const UNIT_REQ_SRV = { inf: 1, mage: 2, cav: 3, treb: 4 };
// Состав/ранги/сила по типам: приводим к полному виду (для старых записей).
function armyInit(pl){
  if (!pl.army || typeof pl.army !== 'object') pl.army = {};
  if (!pl.armyRank || typeof pl.armyRank !== 'object') pl.armyRank = {};
  if (!pl.armyP || typeof pl.armyP !== 'object') pl.armyP = {};
  for (const k of UNIT_KEYS){
    pl.army[k] = clampInt(pl.army[k], 0, 1000000);
    pl.armyRank[k] = clampInt(pl.armyRank[k] || 1, 1, UNIT_RANK_MAX);
    pl.armyP[k] = clampInt(pl.armyP[k], 0, 1e9);
  }
}
function armyRecountP(pl, k){ pl.armyP[k] = (pl.army[k] || 0) * unitPowSrv(k, pl.armyRank[k] || 1); }
// средний контр-множитель стороны A (состав aP) против состава врага bP
function counterMul(aP, bP){
  const at = armyPSum(aP);
  if (!(at > 0)) return 1;
  const bt = armyPSum(bP);
  if (!(bt > 0)) return 1;                       // состав врага неизвестен — без бонусов
  let eff = 0;
  for (const i of UNIT_KEYS){
    const ai = (aP && aP[i]) || 0; if (!ai) continue;
    let m = 0;
    for (const j of UNIT_KEYS){ const bj = ((bP && bP[j]) || 0) / bt; if (bj) m += bj * UNIT_VS[i][j]; }
    eff += ai * m;
  }
  return eff / at;
}
// доли состава в процентах (для разведки/карты)
function armyShareOf(aP){
  const t = armyPSum(aP);
  if (!(t > 0)) return null;
  const out = {};
  for (const k of UNIT_KEYS) out[k] = Math.round(100 * ((aP && aP[k]) || 0) / t);
  return out;
}
// состав защитника: его армия + подкрепления союзников (у каждого свой отряд)
function defArmyPOf(def, now){
  const out = normArmyP(def && def.armyP);
  if (def && def.reinf) for (const r of def.reinf){
    if ((r.expire || 0) > now && r.armyP){ const rp = normArmyP(r.armyP); for (const k of UNIT_KEYS) out[k] += rp[k]; }
  }
  return out;
}
function round2(v){ return Math.round(v * 100) / 100; }
// Уровень оборонительных башен города. Берём из серверной записи города (pl.town.cells),
// а не из присланного клиентом числа: клиент может врать, а планировка города у сервера своя.
function wallLevelOf(pl){
  let m = 0;
  try {
    const cells = pl && pl.town && pl.town.cells;
    if (cells) for (const kk in cells){ const c = cells[kk]; if (c && c.type === 'wall') m = Math.max(m, clampInt(c.level, 1, 30)); }
  } catch(e){}
  return m;
}
function hasTownCells(pl){
  try { const cells = pl && pl.town && pl.town.cells; return !!(cells && Object.keys(cells).length); } catch(e){ return false; }
}
// Единые числа пошаговой осады: считаются на сервере и уходят клиенту, чтобы в окне
// штурма показывались ровно те значения, по которым сервер потом определяет исход.
function siegeBlueprint(defPower, wallLvl){
  const dp = Math.max(0, Math.round(defPower || 0));
  const wl = clampInt(wallLvl, 0, 100);
  const wallMax = Math.max(20, Math.round(dp * 0.6 * (1 + 0.05 * wl)));
  return { wall: wl, defPower: dp, wallMax: wallMax,
           garHp: Math.max(1, Math.round(dp * 3)), garAtk: Math.max(1, Math.round(6 + dp / 10)) };
}

function loadFile(f, def){
  // Читаем основной файл; если он битый (оборванная запись) — берём .bak,
  // а не молча обнуляем базу, как в v2.
  try { return JSON.parse(fs.readFileSync(f, 'utf8')); }
  catch(e){
    try {
      const o = JSON.parse(fs.readFileSync(f + '.bak', 'utf8'));
      console.warn('⚠ ' + path.basename(f) + ' повреждён — восстановлен из .bak');
      return o;
    } catch(e2){
      if (fs.existsSync(f)) console.error('⚠ ' + path.basename(f) + ' повреждён и .bak нет — файл пропущен');
      return def;
    }
  }
}
const lastBak = new Map();
function saveFile(f, obj){
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const tmp = f + '.tmp';
    // без отступов: файл в ~2 раза меньше и пишется быстрее (на Render это заметно)
    fs.writeFileSync(tmp, JSON.stringify(obj));
    // бэкап не чаще раза в 5 минут: не плодим I/O на каждый sync
    if (fs.existsSync(f) && Date.now() - (lastBak.get(f) || 0) > 5 * 60000) {
      try { fs.copyFileSync(f, f + '.bak'); lastBak.set(f, Date.now()); } catch(e){}
    }
    fs.renameSync(tmp, f);   // атомарная подмена: файл всегда либо старый, либо новый
  } catch(e){
    console.error('Не удалось сохранить ' + f + ':', e.message);
  }
}
// players.json пишется не на каждый запрос, а «пачкой»: первый вызов ставит таймер,
// следующие в течение 700 мс просто продлеваются/игнорируются. Раньше каждый /api/sync
// от каждого игрока синхронно переписывал весь файл и блокировал event loop.
// ---- ШАРДИРОВАННОЕ ХРАНЕНИЕ ИГРОКОВ ----
// Вместо перезаписи всего players.json на каждый flush пишем только изменившихся игроков
// в отдельные файлы data/p/<hh>/<md5(key)>.json (атомарно через .tmp). Полный players.json
// остаётся снапшотом и пишется раз в 5 минут (и при SIGTERM) — как резервная копия.
function shardDir(){ return path.join(DATA_DIR, 'p'); }
function shardPath(k){
  const h = crypto.createHash('md5').update(k).digest('hex');
  return path.join(shardDir(), h.slice(0, 2), h + '.json');
}
const __shardLast = new Map();   // key → последняя записанная JSON-строка
function writeShard(k, json){
  try {
    const f = shardPath(k);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    const tmp = f + '.' + process.pid + '.tmp';
    fs.writeFileSync(tmp, json);
    fs.renameSync(tmp, f);
    __shardLast.set(k, json);
  } catch(e){ console.error('shard write «' + k + '»: ' + e.message); }
}
function savePlayersShards(){
  let changed = 0;
  for (const k in players){
    const json = JSON.stringify(players[k]);
    if (__shardLast.get(k) === json) continue;   // не менялся — не пишем
    writeShard(k, json); changed++;
  }
  return changed;
}
function loadPlayersFromShards(){
  try {
    if (!fs.existsSync(shardDir())) return null;
    const out = {}; let n = 0;
    for (const d of fs.readdirSync(shardDir())){
      const dir = path.join(shardDir(), d);
      let st; try { st = fs.statSync(dir); } catch(e){ continue; }
      if (!st.isDirectory()) continue;
      for (const f of fs.readdirSync(dir)){
        if (!f.endsWith('.json')) continue;
        try {
          const pl = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
          if (pl && pl.city){ out[keyOf(pl.city)] = pl; n++; }
        } catch(e){}
      }
    }
    return n ? out : null;
  } catch(e){ return null; }
}
let __playersTimer = null, __snapNext = 0;
const flushPlayers = () => {
  if (__playersTimer){ clearTimeout(__playersTimer); __playersTimer = null; }
  try { savePlayersShards(); } catch(e){ console.error('shards: ' + e.message); }
  saveFile(DATA_FILE, players);
};
const savePlayers = () => {
  if (__playersTimer) return;
  __playersTimer = setTimeout(() => {
    __playersTimer = null;
    let changed = 0;
    try { changed = savePlayersShards(); } catch(e){ console.error('shards: ' + e.message); }
    // полный players.json — редко (снапшот/бэкап), а не на каждый flush
    if (Date.now() >= __snapNext){ __snapNext = Date.now() + 5 * 60000; saveFile(DATA_FILE, players); }
  }, 700);
};
for (const sig of ['SIGTERM', 'SIGINT', 'beforeExit']) {
  try { process.on(sig, () => { try { flushPlayers(); } catch(e){} if (sig !== 'beforeExit') process.exit(0); }); } catch(e){}
}
const saveChat = () => saveFile(CHAT_FILE, chat);
const saveAttacks = () => saveFile(ATTACK_FILE, attacks);
const saveAlliances = () => saveFile(ALLIANCE_FILE, alliances);
function keyOf(name){ return String(name || '').toLowerCase().trim(); }

function jsonHeaders(){
  return {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': (typeof ALLOW_ORIGIN === 'string' ? ALLOW_ORIGIN : '*'),
    'Vary': 'Origin, Accept-Encoding',
    'Access-Control-Allow-Headers': 'Content-Type,X-Admin-Token,X-City-Token',
    'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff'
  };
}
function wantsGzip(res){
  const ae = (res && res.req && res.req.headers && res.req.headers['accept-encoding']) || '';
  return /\bgzip\b/.test(ae);
}
function send(res, code, obj){
  const data = JSON.stringify(obj);
  // крупные JSON (карта, списки) отдаём gzip'ом: 500 КБ → ~70 КБ
  if (data.length > 1400 && typeof zlib !== 'undefined' && zlib && wantsGzip(res)){
    try {
      const gz = zlib.gzipSync(data, { level: 6 });
      const h = jsonHeaders();
      h['Content-Encoding'] = 'gzip';
      h['Content-Length'] = gz.length;
      res.writeHead(code, h);
      return res.end(gz);
    } catch(e){}
  }
  const h2 = jsonHeaders();
  h2['Content-Length'] = Buffer.byteLength(data);
  res.writeHead(code, h2);
  res.end(data);
}
// Небольшой кэш готовых ответов (сжатых): /api/map пересобирается не чаще раза в TTL.
const __sendCache = new Map();
function sendCached(res, code, key, obj, ttlMs){
  const now = Date.now();
  let e = __sendCache.get(key);
  if (!e || e.code !== code || now - e.ts > ttlMs){
    const json = JSON.stringify(obj);
    e = { ts: now, code: code, json: json, gz: null };
    if (json.length > 8000){ try { e.gz = zlib.gzipSync(json, { level: 5 }); } catch(err){ e.gz = null; } }
    __sendCache.set(key, e);
    if (__sendCache.size > 96){ const k0 = __sendCache.keys().next().value; __sendCache.delete(k0); }
  }
  const h = jsonHeaders();
  if (e.gz && wantsGzip(res)){
    h['Content-Encoding'] = 'gzip'; h['Content-Length'] = e.gz.length;
    res.writeHead(code, h); return res.end(e.gz);
  }
  h['Content-Length'] = Buffer.byteLength(e.json);
  res.writeHead(code, h); res.end(e.json);
}
function body(req){
  return new Promise((ok, bad) => {
    let b = '', killed = false;
    req.on('data', c => {
      if (killed) return;
      b += c;
      if (b.length > 262144) { killed = true; bad(new Error('too large')); req.destroy(); }
    });
    req.on('end', () => { if (killed) return; try { ok(b ? JSON.parse(b) : {}); } catch(e){ bad(e); } });
    req.on('error', bad);
  });
}
const clampInt = (v, min, max) => Math.max(min, Math.min(max, Math.round(Number(v) || 0)));

// Бюджет на «прирост, о котором сообщил клиент»: сервер не верит числу на слово,
// а ограничивает, насколько ценность может вырасти за окно (по городу, окно скользящее).
function budgetOk(pl, key, amount, limit, windowMs){
  const now = Date.now();
  if (!pl.budget || typeof pl.budget !== 'object') pl.budget = {};
  const arr = (pl.budget[key] || []).filter(x => x && now - x.t < windowMs);
  const used = arr.reduce((a, x) => a + x.n, 0);
  if (used + amount > limit){ pl.budget[key] = arr; return false; }
  arr.push({ t: now, n: amount });
  pl.budget[key] = arr;
  return true;
}

// ============================================================
// v3: безопасность, владение городом и целостность данных
// ============================================================
const ALLOW_ORIGIN = process.env.GA_ALLOW_ORIGIN || '*';
const ALLOW_TEST_DONATE = process.env.GA_ALLOW_TEST_DONATE === '1';
const ADMIN_TOKEN_TTL = 7 * 24 * 3600 * 1000;

// Имя города: только буквы, цифры, пробел, . , ' - — без HTML и кавычек.
// Это закрывает stored XSS на клиенте: сервер не принимает разметку.
function validName(raw) {
  const name = String(raw == null ? '' : raw).replace(/\s+/g, ' ').trim();
  if (name.length < 2 || name.length > 20) return null;
  if (!/^[0-9A-Za-zА-Яа-яЁё][0-9A-Za-zА-Яа-яЁё .,'’\-]*$/.test(name)) return null;
  if (/[<>"'`&\\\/]/.test(name)) return null;
  return name;
}

// Секрет устройства: выдаётся городу при первом sync, клиент хранит его в сейве.
// Дальше любые действия от имени города требуют совпадения секрета.
function ensureSecret(pl) {
  if (!pl.secret) pl.secret = crypto.randomBytes(24).toString('hex');
  return pl.secret;
}
function tokenOf(req) { return String(req.headers['x-city-token'] || ''); }
function ownerOk(req, pl) {
  if (!pl || !pl.secret) return false;
  const a = Buffer.from(tokenOf(req));
  const b = Buffer.from(pl.secret);
  return a.length === b.length && a.length > 0 && crypto.timingSafeEqual(a, b);
}
function denyOwner(res) {
  return send(res, 403, { error: 'Этот город привязан к другому устройству — подключитесь с него', code: 'not_owner' });
}
// 'hard' — чужое устройство не действует от имени города (по умолчанию).
// 'soft' — режим миграции: пропускаем, но пишем предупреждение в лог.
const OWNER_MODE = process.env.GA_OWNER_MODE || 'hard';
const GRANT_BUDGET_HOUR = 60000;   // максимум наград ресурсами на город в час
function ownerGuard(res, req, pl) {
  // Непривязанный город (старый клиент, ещё не слал claim) — пропускаем.
  // Привязка происходит только по явному claim, иначе клиент остаётся без
  // токена и любое действие получает 403 — это и ломало набеги.
  if (!pl.secret){
    // Город ещё не привязан к устройству (не было sync с claim) — сначала синхронизация.
    return send(res, 403, { error: 'Сначала подключитесь к серверу (синхронизация)', code: 'needs_claim' }), false;
  }
  if (ownerOk(req, pl)) return true;
  if (OWNER_MODE === 'soft') {
    if (!pl.ownerWarned) { pl.ownerWarned = true; console.warn('⚠ soft-режим: город «' + pl.city + '» без токена'); }
    return true;
  }
  denyOwner(res);
  return false;
}

// Простой лимитер по IP: не даёт залить API и перебирать пароли.
const ipHits = new Map();
function rateLimit(req, bucket, limit, windowMs) {
  const ip = (req.socket && req.socket.remoteAddress) || 'unknown';
  return rateLimitK(bucket, ip, limit, windowMs);
}
// Лимит по произвольному ключу (например, по городу/токену, а не по IP) — чтобы за одним
// NAT/провайдером могли спокойно играть десятки игроков.
function rateLimitK(bucket, key, limit, windowMs) {
  const k = bucket + '|' + key;
  const now = Date.now();
  const arr = (ipHits.get(k) || []).filter(t => now - t < windowMs);
  if (arr.length >= limit) { ipHits.set(k, arr); return false; }
  arr.push(now);
  ipHits.set(k, arr);
  if (ipHits.size > 8000) ipHits.clear();
  return true;
}

// Бой считает сервер: сила атакующего — из его записи, оборона — из записи цели
// плюс подкрепления и стена. Клиент больше не присылает ни power, ни win.
// atkOverride / defOverride — уже эффективные силы (с контр-множителями), если переданы
function resolveBattle(att, def, now, atkOverride, defOverride) {
  const atkPower = Math.max(0, Math.round(atkOverride != null ? atkOverride : (att.armyPower || 0)));
  const wallMul = 1 + 0.05 * clampInt(def.wall, 0, 100);
  const defPower = Math.round((defOverride != null ? defOverride : defPowerOf(def, now)) * wallMul);
  const roll = 0.9 + Math.random() * 0.2;            // ±10% удачи
  const win = atkPower * roll > defPower;
  const total = atkPower * roll + defPower;
  const attLoss = total > 0 ? Math.min(0.95, defPower / total) : 0;
  const defLoss = total > 0 ? Math.min(0.95, (atkPower * roll) / total) : 0;
  return { win, atkPower, defPower, attLoss, defLoss };
}



// ============================================================
// ЭТАП 2: серверная экономика (ресурсы, постройки, очереди)
// Клиент больше не присылает золото/провизию «как есть» — считает сервер.
// ============================================================
const ECON_RES = ['wood', 'stone', 'food', 'gold'];
const ECON_B = {
  sawmill:    { name: 'Лесопилка',    prod: 'wood',  base: 6,  cap: 0 },
  quarry:     { name: 'Каменоломня',  prod: 'stone', base: 5,  cap: 0 },
  farm:       { name: 'Ферма',        prod: 'food',  base: 6,  cap: 0 },
  market:     { name: 'Рынок',        prod: 'gold',  base: 4,  cap: 0 },
  storehouse: { name: 'Склад',        prod: null,    base: 0,  cap: 220 },
  granary:    { name: 'Амбар',        prod: null,    base: 0,  cap: 220 },
  barracks:   { name: 'Казармы',      prod: null,    base: 0,  cap: 0 },
  house:      { name: 'Дом',          prod: null,    base: 0,  cap: 0 },
  wall:       { name: 'Башня',        prod: null,    base: 0,  cap: 0 },
  townhall:   { name: 'Ратуша',       prod: null,    base: 0,  cap: 0 }
};
const ECON_MAX_LVL = 30;

function econCost(type, lvl) {
  const c = { wood: 0, stone: 0, food: 0, gold: 0 };
  if (type === 'sawmill' || type === 'quarry' || type === 'farm') { c.wood = 25*lvl; c.stone = 15*lvl; }
  else if (type === 'market') { c.wood = 30*lvl; c.stone = 20*lvl; c.gold = 10*lvl; }
  else if (type === 'storehouse' || type === 'granary') { c.wood = 40*lvl; c.stone = 35*lvl; }
  else if (type === 'barracks') { c.wood = 60*lvl; c.stone = 50*lvl; c.gold = 20*lvl; }
  else if (type === 'house') { c.wood = 20*lvl; c.stone = 10*lvl; }
  else if (type === 'wall') { c.stone = 45*lvl; c.wood = 20*lvl; }
  else if (type === 'townhall') { c.wood = 80*lvl; c.stone = 70*lvl; c.gold = 30*lvl; }
  else return null;
  return c;
}
function econBuildSeconds(type, lvl, townhallLvl) {
  const base = 20 + lvl * 12;
  return Math.max(5, Math.round(base / (1 + 0.08 * Math.max(0, (townhallLvl || 1) - 1))));
}

function econInit(pl) {
  if (!pl.econ) {
    pl.econ = {
      res: { wood: 350, stone: 250, food: 300, gold: 150 },
      b: { sawmill: 1, quarry: 1, farm: 1, market: 1, storehouse: 1, granary: 1 },
      q: null,          // { type, lvl, end }
      lastTick: Date.now()
    };
  }
  return pl.econ;
}

function econCap(econ, res) {
  if (res === 'food') return 800 + 220 * ((econ.b.granary || 1) - 1);
  return 800 + 220 * ((econ.b.storehouse || 1) - 1);
}

function econRate(econ, res) {
  let rate = 0;
  for (const type in econ.b) {
    const def = ECON_B[type];
    if (!def || def.prod !== res) continue;
    const lvl = econ.b[type] || 0;
    if (lvl > 0) rate += def.base * lvl;      // в минуту
  }
  return rate;
}

function econTick(pl, now) {
  const e = econInit(pl);
  const dt = Math.max(0, now - (e.lastTick || now)) / 60000;   // минуты
  e.lastTick = now;
  for (const r of ECON_RES) {
    const cap = econCap(e, r);
    e.res[r] = Math.min(cap, (e.res[r] || 0) + econRate(e, r) * dt);
  }
  // завершение стройки
  if (e.q && e.q.end <= now) {
    const done = e.q;
    e.b[done.type] = done.lvl;
    e.q = null;
    return done;
  }
  return null;
}

function econStartBuild(pl, type) {
  const e = econInit(pl);
  const def = ECON_B[type];
  if (!def) return { error: 'Неизвестное здание' };
  if (e.q) return { error: 'Стройка уже идёт: ' + (ECON_B[e.q.type].name) };
  const lvl = (e.b[type] || 0) + 1;
  if (lvl > ECON_MAX_LVL) return { error: 'Максимальный уровень' };
  if (type !== 'townhall' && (e.b.townhall || 0) > 0 && lvl > (e.b.townhall || 0) + 3)
    return { error: 'Нужна ратуша выше уровнем' };
  const cost = econCost(type, lvl);
  if (!cost) return { error: 'Нельзя построить' };
  for (const r of ECON_RES) if ((e.res[r] || 0) < cost[r]) return { error: 'Не хватает ' + r };
  for (const r of ECON_RES) e.res[r] -= cost[r];
  const sec = econBuildSeconds(type, lvl, e.b.townhall || 1);
  e.q = { type, lvl, end: Date.now() + sec * 1000 };
  return { ok: true, queue: e.q, cost };
}

function econView(pl) {
  const e = econInit(pl);
  econTick(pl, Date.now());
  const out = { res: {}, rate: {}, cap: {}, b: {}, queue: null, maxLvl: ECON_MAX_LVL };
  for (const r of ECON_RES) {
    out.res[r] = Math.floor(e.res[r] || 0);
    out.rate[r] = econRate(e, r);
    out.cap[r] = econCap(e, r);
  }
  for (const type in ECON_B) {
    const lvl = e.b[type] || 0;
    const next = lvl + 1;
    out.b[type] = { lvl, name: ECON_B[type].name, cost: econCost(type, next), time: econBuildSeconds(type, next, e.b.townhall || 1) };
  }
  if (e.q) out.queue = { type: e.q.type, lvl: e.q.lvl, end: e.q.end, name: ECON_B[e.q.type].name };
  return out;
}


// ============================================================
// ЭТАП 2b: ГОРОД НА СЕРВЕРЕ
// Сервер хранит клетки города, уровни, очередь и ресурсы.
// Клиент рисует то, что пришло, и шлёт команды — не считает сам.
// ============================================================
const GRIDN = 15;
const CITY_MAXLVL = 30;
const CITY_PROD = { sawmill:{wood:14}, quarry:{stone:11}, farm:{food:16}, market:{gold:9} };
// Планировка города: какие клетки под какое здание (совпадает с SLOTS в game.html).
// Сервер сам проверяет участок — иначе через API можно застроить всю сетку.
const CITY_SLOTS = {
  '7_7':'townhall', '7_9':'market', '5_7':'healer', '9_7':'scouts',
  '5_9':'granary', '9_9':'granary', '5_5':'storehouse', '9_5':'storehouse',
  '7_5':'house', '7_3':'house', '7_11':'house', '5_11':'house',
  '1_3':'sawmill', '1_5':'sawmill', '3_1':'sawmill', '5_1':'sawmill', '3_3':'sawmill',
  '13_9':'quarry', '13_11':'quarry', '11_11':'quarry', '11_9':'quarry', '9_11':'quarry',
  '1_9':'farm', '3_9':'farm', '1_11':'farm', '3_11':'farm', '3_13':'farm',
  '11_1':'barracks', '11_3':'barracks', '13_3':'barracks', '9_1':'barracks',
  '0_0':'wall', '0_14':'wall', '14_0':'wall', '14_14':'wall'
};
// сколько очередей стройки открыто (1..4; вторая-четвёртая покупаются за дукаты)
function citySlotsOf(c){ return Math.max(1, Math.min(4, clampInt(c && c.buildSlots, 1, 4) || 1)); }
const CITY_COST = {
  townhall:   l => ({ stone: 120*l*l, wood: 90*l*l, gold: 60*l }),
  sawmill:    l => ({ wood: 60*l, stone: 40*l, gold: 20*l }),
  quarry:     l => ({ wood: 80*l, gold: 30*l }),
  farm:       l => ({ wood: 70*l, stone: 30*l }),
  market:     l => ({ wood: 90*l, stone: 60*l }),
  storehouse: l => ({ wood: 120*l, stone: 160*l, gold: 30*l }),
  granary:    l => ({ wood: 100*l, stone: 60*l, gold: 20*l }),
  healer:     l => ({ wood: 90*l, stone: 40*l, gold: 50*l }),
  barracks:   l => ({ wood: 100*l, stone: 80*l, food: 40*l }),
  scouts:     l => ({ wood: 120*l, gold: 80*l }),
  house:      l => ({ wood: 50*l, stone: 25*l }),
  wall:       l => ({ stone: 110*l, wood: 40*l, gold: 30*l })
};

function cityInit(pl) {
  if (!pl.town) {
    pl.town = {
      cells: { '7_7': { type: 'townhall', level: 1 } },
      res: { wood: 350, stone: 250, food: 300, gold: 150 },
      queues: [],
      q: null,
      buildSlots: 1,
      lastTick: Date.now()
    };
  }
  const t = pl.town;
  if (!Array.isArray(t.queues)) t.queues = [];
  // совместимость со старым форматом: одиночная очередь лежала в t.q
  if (t.q && typeof t.q === 'object' && !t.queues.length) t.queues.push(t.q);
  t.q = t.queues[0] || null;
  if (!(t.buildSlots >= 1)) t.buildSlots = 1;
  return t;
}

function cityLevel(c, type) {
  let m = 0;
  for (const k in c.cells) if (c.cells[k].type === type) m = Math.max(m, c.cells[k].level);
  return m;
}
// Сумма уровней всех построек этого типа (склады и амбары складываются: каждый даёт
// +2000 / +600 за свой уровень, а не только самый высокий).
// 2000 за уровень склада подобрано под цену ратуши 120·l²: при двух складах (l−1)-го ур.
// потолок 1200+4000·(l−1) ≥ 120·l² на всех уровнях до 30 (TH 30: 117 200 против 108 000).
function cityLevelSum(c, type) {
  let sum = 0;
  for (const k in c.cells) if (c.cells[k].type === type) sum += clampInt(c.cells[k].level, 0, CITY_MAXLVL);
  return sum;
}
function cityCap(c, res, pl) {
  let base = res === 'food' ? 800 + cityLevelSum(c, 'granary') * 600 : 1200 + cityLevelSum(c, 'storehouse') * 2000;
  // умение альянса «Просторные склады»: +2% за уровень
  if (pl && pl.alliance) base *= (1 + allyBonus(pl.alliance, 'cap'));
  return Math.round(base);
}
// Множители добычи — зеркало клиентского prodMul(): бонус фракции к еде/золоту,
// репутация (±20% на краях шкалы −100..100), спутник-кузнец (+10%) и таланты
// героя/наследие (pl.talProd — доли по ресурсам, приходят в sync).
const FACTION_FOOD = { ibero: 1.15 }, FACTION_GOLD = { rhine: 1.15 };
function cityProdMul(pl, res) {
  let m = 1;
  if (res === 'food' && FACTION_FOOD[pl.faction]) m *= FACTION_FOOD[pl.faction];
  if (res === 'gold' && FACTION_GOLD[pl.faction]) m *= FACTION_GOLD[pl.faction];
  m *= (1 + clampInt(pl && pl.rep, -100, 100) / 500);
  if (pl && pl.comp === 'gnome') m *= 1.1;
  const tb = pl && pl.talProd && Number(pl.talProd[res]);
  if (tb > 0) m *= (1 + Math.min(3, tb));
  // умение альянса «Добыча города»: +2% за уровень
  if (pl && pl.alliance) m *= (1 + allyBonus(pl.alliance, 'prod'));
  return m;
}
function cityRate(c, res, pl) {
  let r = 0;
  for (const k in c.cells) {
    const cell = c.cells[k], p = CITY_PROD[cell.type];
    if (p && p[res]) r += p[res] * cell.level;
  }
  return r * cityProdMul(pl, res);
}
function cityCost(type, lvl) {
  const f = CITY_COST[type];
  if (!f) return null;
  const c = { wood: 0, stone: 0, food: 0, gold: 0 };
  const src = f(lvl);
  for (const k in src) c[k] = src[k];
  return c;
}

function cityTick(pl, now) {
  const c = cityInit(pl);
  const dt = Math.max(0, now - (c.lastTick || now)) / 60000;
  c.lastTick = now;
  for (const r of ['wood', 'stone', 'food', 'gold']) {
    const cap = cityCap(c, r, pl);
    c.res[r] = Math.min(cap, (c.res[r] || 0) + cityRate(c, r, pl) * dt);
  }
  if (c.queues.length){
    for (const q of c.queues){
      // битый срок (строка/NaN) — приводим к числу, иначе стройка «висит» вечно на 0:00
      const endNum = Number(q.end);
      q.end = isFinite(endNum) ? endNum : now - 1;
    }
    const left = [];
    for (const q of c.queues){
      if (q.end <= now){
        const key = q.c + '_' + q.r;
        const cell = c.cells[key];
        if (cell) cell.level = q.target;
        else c.cells[key] = { type: q.type, level: q.target };
      } else left.push(q);
    }
    c.queues = left;
  }
  c.q = c.queues[0] || null;
  return c;
}

// Цена ускорения стройки (зеркало клиентских speedDucats / speedGems).
// Дукаты 🪙 — мгновенное завершение целиком: 100 🪙/сутки × 1.03^(ур−1), почасовая точность.
function speedDucats(leftMs, lvl) {
  const hours = Math.max(0, Number(leftMs) || 0) / 3600000;
  const rate = (100 / 24) * (1 + 0.03 * Math.max(0, clampInt(lvl, 1, 100) - 1));
  return Math.max(1, Math.ceil(hours * rate));
}
// Кристаллы 💎 — только «подтолкнуть»: −1 час (или достроить, если осталось меньше часа),
// курс 3 💎 за «дукат-час» (в 1.5 раза хуже обмена 10 🪙 → 20 💎), минимум 2 💎.
function speedGems(leftMs, lvl) {
  const cut = Math.min(Math.max(0, Number(leftMs) || 0), 3600000);
  const hours = cut / 3600000;
  const rate = (100 / 24) * (1 + 0.03 * Math.max(0, clampInt(lvl, 1, 100) - 1)) * 3;
  return Math.max(2, Math.ceil(hours * rate));
}
function cityBuild(pl, cc, rr, type) {
  const c = cityInit(pl);
  cityTick(pl, Date.now());
  cc = Math.round(Number(cc)); rr = Math.round(Number(rr));
  if (!CITY_COST[type]) return { error: 'Неизвестное здание' };
  const key = cc + '_' + rr;
  const slot = CITY_SLOTS[key];
  if (!slot) return { error: 'Здесь нельзя строить — участок не отведён под постройки' };
  if (slot !== type) return { error: 'Этот участок отведён под другое здание' };
  const slots = citySlotsOf(c);
  if (c.queues.length >= slots)
    return { error: 'Все очереди стройки заняты (' + c.queues.length + '/' + slots + ')' +
      (slots < 4 ? ' — следующую очередь откройте за дукаты в лавке' : '') };
  if (c.queues.some(q => q.c === cc && q.r === rr)) return { error: 'Здесь уже идёт стройка — дождитесь завершения' };
  const cell = c.cells[key];
  if (cell && cell.type !== type) return { error: 'Клетка занята другим зданием' };
  const target = (cell ? cell.level : 0) + 1;
  if (target > CITY_MAXLVL) return { error: 'Максимальный уровень' };
  const thLvl = cityLevel(c, 'townhall');
  // Постройки не могут быть выше ратуши: ратуша задаёт потолок уровней
  if (type !== 'townhall' && target > thLvl)
    return { error: 'Нужна ратуша выше уровнем: постройки не выше ратуши (сейчас ур.' + thLvl + ')' };
  const cost = cityCost(type, target);
  for (const r in cost) if ((c.res[r] || 0) < cost[r]) return { error: 'Не хватает ресурсов' };
  for (const r in cost) c.res[r] -= cost[r];
  const baseSecs = target <= 5 ? target * 60 : Math.min(604800, Math.round(300 * Math.pow(1.35, target - 5)));
  const talCut = Math.min(0.5, Math.max(0, Number(pl.talBuild) || 0));            // талант «Зодчий»
  const allyCut = Math.min(0.5, allyBonus(pl.alliance, 'build'));                 // умение альянса «Скорость стройки»
  const secs = Math.max(5, Math.round(baseSecs * (1 - talCut) * (1 - allyCut)));
  c.queues.push({ c: cc, r: rr, type, target, end: Date.now() + secs * 1000 });
  c.q = c.queues[0] || null;
  return { ok: true, city: cityView(pl) };
}

// уровень лагеря разведчиков у игрока (0 — не построен)
function scoutLvlOf(pl) {
  return pl && pl.town ? cityLevel(pl.town, 'scouts') : 0;
}

function cityView(pl) {
  const c = cityInit(pl);
  cityTick(pl, Date.now());
  const res = {}, rate = {}, cap = {};
  for (const r of ['wood', 'stone', 'food', 'gold']) {
    res[r] = Math.floor(c.res[r] || 0);
    rate[r] = cityRate(c, r, pl);
    cap[r] = cityCap(c, r, pl);
  }
  return { cells: c.cells, res, rate, cap, q: c.queues[0] || null, queues: c.queues, buildSlots: citySlotsOf(c), maxLvl: CITY_MAXLVL };
}

function floorRes(res){
  return { wood: Math.floor(res.wood || 0), stone: Math.floor(res.stone || 0),
           food: Math.floor(res.food || 0), gold: Math.floor(res.gold || 0) };
}

// Пакеты дукатов — должны совпадать с DPACKS в игре
const PACKS = { p100: { ducats: 100, price: 99, name: 'Горсть дукатов' }, p500: { ducats: 500, price: 449, name: 'Кошель дукатов' }, p1200: { ducats: 1200, price: 999, name: 'Сундук дукатов' } };

// -------- ЗАНЯТОСТЬ КЛЕТОК МИРА --------
// Клетка занята, если на ней стоит город другого игрока, NPC-крепость или босс.
function cellBusy(x, y, exceptKey){
  for (const k in players){
    if (k === exceptKey) continue;
    const pl = players[k]; if (!pl || pl.banned) continue;
    if (pl.x === x && pl.y === y) return true;
  }
  for (const n of NPCS) if (n.x === x && n.y === y) return true;
  for (const b of BOSSES) if (b.x === x && b.y === y) return true;
  return false;
}
// Свободная клетка для нового города: ближайшая к хеш-позиции имени (хеш остаётся «якорем»,
// но при совпадении ищем ближайшую свободную по спирали — карта заполняется без наложений).
function freeCellFor(city){
  const N = WORLD_SIZE;
  const h = crypto.createHash('md5').update(keyOf(city)).digest();
  const hx = h[0] % N, hy = h[1] % N;
  if (!cellBusy(hx, hy)) return { x: hx, y: hy };
  let best = null, bestD = Infinity;
  for (let r = 1; r < N; r++){
    if (best && r * r > bestD) break;
    for (let dy = -r; dy <= r; dy++) for (let dx = -r; dx <= r; dx++){
      if (Math.max(Math.abs(dx), Math.abs(dy)) !== r) continue;
      const x = hx + dx, y = hy + dy;
      if (x < 0 || y < 0 || x >= N || y >= N) continue;
      const d = dx * dx + dy * dy;
      if (d < bestD && !cellBusy(x, y)){ bestD = d; best = { x: x, y: y }; }
    }
  }
  if (best) return best;
  // карта полностью забита — отдаём якорную клетку (дальше город можно перенести вручную)
  return { x: hx, y: hy };
}
function emptyPlayer(city){
  // координаты на глобальной карте: хеш имени как якорь, но только на свободную клетку
  const c = freeCellFor(city);
  const x = c.x, y = c.y;
  return { city: city, x: x, y: y, heroLvl: 1, dungeon: 1, wave: 0, rep: 0,
           endlessBest: 0, ducats: 0, armyPower: 0, wall: 1,
           gold: 0, food: 0, updated: Date.now(), banned: false,
           units: {}, merchant: 0, merchantPending: 0, npcWins: 0, bp: {}, bpHires: { day: '', used: 0 }, elite: [], eliteLvl: {} };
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
const zlib = require('zlib');
const gzCache = new Map();   // key: etag → Buffer
function serveStatic(req, res, data, type){
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
  const etag = '"' + crypto.createHash('md5').update(buf).digest('hex').slice(0, 16) + '"';
  if (req.headers['if-none-match'] === etag) { res.writeHead(304, { ETag: etag }); return res.end(); }
  const headers = {
    'Content-Type': type,
    'Cache-Control': 'public, max-age=60',
    'ETag': etag,
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer'
  };
  // game.html ~1 МБ: без gzip это 1 МБ на каждое открытие, с gzip — ~250 КБ
  if (buf.length > 1024 && /gzip/.test(String(req.headers['accept-encoding'] || ''))) {
    let gz = gzCache.get(etag);
    if (!gz) {
      gz = zlib.gzipSync(buf, { level: 6 });
      if (gzCache.size > 8) gzCache.clear();
      gzCache.set(etag, gz);
    }
    headers['Content-Encoding'] = 'gzip';
    headers['Vary'] = 'Accept-Encoding';
    headers['Content-Length'] = gz.length;
    res.writeHead(200, headers);
    return res.end(gz);
  }
  headers['Content-Length'] = buf.length;
  res.writeHead(200, headers);
  res.end(buf);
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
const ICON512_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAgAAAAIACAMAAADDpiTIAAAAllBMVEX/6ajwyWrJpEoQGioQGSkQGSgQGScRGSYRGSUQGSYSGCMSGCISGCETGCATGB8SGCARGSQRGCQRGCMbFAkZFAwZFAsZFAoZFAkYFQ8YFQ4YFA4YFA0YFAwXFRIXFREXFRAXFQ8UFxwUFxsVFxkUFxoUFxkVFhkTFx4TFx0TFxwWFhYVFhgVFhcVFhYWFhUWFhQWFRMWFRKqh9eGAAAGAklEQVR42u3Sx3IVQRBE0cFoxMMK7xHe2///OYK9MDNBdFR1nrvvRVee5UJiy9lFnuJiXsvvCzyG/bMFLPbPFrCYP5vAYv9sAYv9swUs9s8WAAAA9k8WsNg/W8Bi/2wBAABg/2QBAAAAQDSAo4yW7YUcBgAAAADA/qkCAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAKIFHAEAQMBh1ox2AAg5zEpA8v4AAAAAAATE7g8AAAQk758EYLV/OIDV/gAAkAxgtX84gNX+4QBW+4cD+CuBuHOsBCTvvy6HvP6wf+AxDgcEcudPBXCWgdQ7HHKzfjgA/QJwrOgAAEAACAABIAAEgAAQAAJAEQAuKToAABAAAkAACAABIAAEgAAQAHU6t71S7wEAAAAAAACgHICTHu0YoNT7sgEAAAAAAAAAAAAAAAAAAACQBeBmj3YMUOp92QAAAAAAAAAAAAAAAAAAAADIAnCrRzsGKPW+bAAAAAAAAAAAAAAAAAAAAAAAAEAQgMs92jFAqfdlAwAAAAAAAAAAAAAgEcCVHu0YoNT7sgEAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA0nb5SAAAAAAAAAAAAACUBXK1ecwDVzwsAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABMC+BG9ZoDqH5eAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAGYGcK16zQFUPy8A6QCuV685gOrnBQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAACAWQDc/peyALyrXnMA1c8LAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAADAnADeV685gOrnBQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAKYF8KF6zQFUPy8AAAAQDeBF9ZoDqH5eAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAGByAC+r1xxA9fMCAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA0wJ4Xb3mAKqfFwAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAgDkBvKlecwDVzwsAAEkAxgcAAAAAAAAAAABQEsCr6jUHUP28y9vqNQdQ/bwAAAAAAAAAAAAAAAAAQByAT9VrDqD6eQEAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAJgTwOfqNQdQ/bwAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAADAtAC+VK85gOrnBQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAmB/Cxes0BVD8vAAAAEA3ga/WaA6h+XgAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAGBaAN+q1xxA9fMCAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAMD/6Py+mgPY+WsAABgE4PuwANjQsFUAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAACAaQH8GBYAGxq2CgDpAJ4OC4ANDVsFAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAgJkBPBsWABsatgoAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAwLYDTYQGwoWGrAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAMCeA58MCYEPDVgEAAAAAAAAAAAAAIBHAg2EBsKFhqwAAAAAAAAAAAAAAAAAAAAAAAABBAB4OC4ANDVsFAACUHAAACAABIACUCOCRogMAAAEgAASAABAAygLwWNEBAIAAEAACQAAIAAEgAASAABAAAkAAaFoATxQdAAAIAAEgAASAABAAAkAAKALAHUUHAAACQAAoFMBdRQcAAAJAAAgAASAABIAAEAACQAAIAAGgaQHcU3QAACAABIAAEAACQAAIAAEgAASAABAAAkBzAriv6AAAQAAIAAEgAASAABAAAkAACAABIAA0az8BBmZ9S8MkvT0AAAAASUVORK5CYII=';
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const p = url.pathname;
  if (req.method === 'OPTIONS') return send(res, 204, {});
  try {
    // ---------- игра и PWA ----------
    if (req.method === 'GET' && (p === '/' || p === '/index.html' || p === '/game.html')){
      try { const gh = fs.readFileSync('./game.html'); return serveStatic(req, res, Buffer.from(gh.toString('utf8').replace(/__BUILD__/g, getClientVer())), 'text/html; charset=utf-8'); }
      catch(e){ return send(res, 404, { error: 'Игра не найдена: положите файл game.html рядом с server.js' }); }
    }
    if (req.method === 'GET' && p === '/manifest.json') return serveStatic(req, res, Buffer.from(MANIFEST_JSON), 'application/manifest+json');
    if (req.method === 'GET' && p === '/sw.js') return serveStatic(req, res, Buffer.from(SW_JS), 'application/javascript');
    if (req.method === 'GET' && p === '/icon-192.png') return serveStatic(req, res, Buffer.from(ICON192_B64, 'base64'), 'image/png');
    if (req.method === 'GET' && p === '/icon-512.png') return serveStatic(req, res, Buffer.from(ICON512_B64, 'base64'), 'image/png');

    // ---------- база ----------
    if (req.method === 'GET' && p === '/api/health'){
      return send(res, 200, { ok: true, name: 'Летопись Королевства', version: 2, clientVersion: getClientVer(),
        players: Object.keys(players).length, chat: chat.length, admin: !!ADMIN_PASS });
    }
    if (req.method === 'POST' && p === '/api/sync'){
      const b = await body(req);
      const cityName = validName(b.city);
      // лимит — на город (игрока), а не на IP: за одним NAT может быть много игроков
      const rlKey = cityName ? ('c:' + keyOf(cityName)) : ('ip:' + ((req.socket && req.socket.remoteAddress) || 'unknown'));
      if (!rateLimitK('sync', rlKey, 60, 60000)) return send(res, 429, { error: 'Слишком часто — подождите минуту' });
      if (!cityName) return send(res, 400, { error: 'Имя города: 2–20 символов, только буквы, цифры, пробел и . , \' -' });
      const k = keyOf(cityName);
      const prev = players[k];
      if (prev && prev.banned) return send(res, 403, { error: 'Город забанен' });
      const pl = prev || emptyPlayer(cityName);
      // Привязка к устройству — только когда клиент сам об этом просит (claim),
      // и только если город ещё ни к кому не привязан.
      const claimedNow = (b.claim === true && !pl.secret);
      if (claimedNow) ensureSecret(pl);          // привязка в этом же запросе
      // чужое устройство = у города есть секрет, а токен не совпал
      const locked = !claimedNow && !!(pl.secret && !ownerOk(req, pl));
      if (!locked) pl.lastSeen = Date.now();
      // админ-сброс: не принимаем рейтинги, пока клиент не подтвердит обнуление
      if (pl.hardReset && !b.resetAck){
        return send(res, 200, { ok: true, name: 'Летопись Королевства', hardReset: true,
          incoming: pl.incoming || null, lastRaid: pl.lastRaid || null });
      }
      if (pl.hardReset && b.resetAck) delete pl.hardReset;
      if (allyHeal(pl)) savePlayers();
      if (locked) {
        settleWorld(Date.now());
        return send(res, 200, { ok: true, name: 'Летопись Королевства', locked: true,
          error: 'Город привязан к другому устройству — прогресс только для чтения',
          incoming: pl.incoming || null, lastRaid: pl.lastRaid || null,
          ally: pl.alliance ? { name: pl.alliance, perks: allyPerksOf(pl.alliance), perkProg: allyProgressOf(pl.alliance), leader: (alliances[keyOf(pl.alliance)] || {}).leader || null, open: !!(alliances[keyOf(pl.alliance)] || {}).open } : null,
        invites: (pl.invites && Object.keys(pl.invites).length) ? Object.keys(pl.invites).map(n => pl.invites[n]) : null,
          city: cityView(pl),
          saved: { gold: pl.gold || 0, food: pl.food || 0, ducats: pl.ducats || 0, heroLvl: pl.heroLvl || 1,
            dungeon: pl.dungeon || 1, wave: pl.wave || 0, rep: pl.rep || 0, endlessBest: pl.endlessBest || 0,
            wall: pl.wall || 0, shieldUntil: pl.shieldUntil || 0, alliance: pl.alliance || null, armyPower: pl.armyPower || 0, gems: pl.gems || 0 } });
      }
      settleWorld(Date.now());
      // Первый sync города (бюджетов ещё нет) — разрешаем перенести уже накопленное,
      // но не больше жёстких потолков; дальше прирост ограничен бюджетами.
      const FIRST_SYNC = !pl.budget;
      // рейтинг-поля: только вверх (нельзя откатить рекорд)
      // Прогресс (герой/подземелья/волны/бесконечное): только вверх, с часовым бюджетом
      // и паузой между новыми ступенями — скрипт не может «перепрыгнуть» сотню уровней
      // или пройти все этажи подземелья за минуту.
      {
        const nowP = Date.now();
        const upHero = clampInt(b.heroLvl, 1, 200) - (pl.heroLvl || 1);
        if (upHero > 0 && budgetOk(pl, 'hero', upHero, 5, 3600000)) pl.heroLvl = (pl.heroLvl || 1) + upHero;
        // новый этаж подземелья — не чаще одного раза в 3 минуты (и не больше +10/час)
        const upDun = clampInt(b.dungeon, 1, 500) - (pl.dungeon || 1);
        if (upDun > 0 && nowP - (pl.dungeonAt || 0) >= 3 * 60000 && budgetOk(pl, 'dungeon', upDun, 10, 3600000)){
          pl.dungeon = (pl.dungeon || 1) + upDun;
          pl.dungeonAt = nowP;
        }
        // новая волна выживания — не чаще раза в 2 минуты (и не больше +25/час)
        const upWave = clampInt(b.wave, 0, 500) - (pl.wave || 0);
        if (upWave > 0 && nowP - (pl.waveAt || 0) >= 2 * 60000 && budgetOk(pl, 'wave', upWave, 25, 3600000)){
          pl.wave = (pl.wave || 0) + upWave;
          pl.waveAt = nowP;
        }
        const upEnd = clampInt(b.endlessBest, 0, 100000) - (pl.endlessBest || 0);
        if (upEnd > 0 && budgetOk(pl, 'endless', upEnd, 2000, 3600000)) pl.endlessBest = (pl.endlessBest || 0) + upEnd;
      }
      // Герой: сервер хранит состояние (уровень/опыт/класс/очки/таланты/снаряжение)
      // и сам считает статы. Присланное клиентом нормализуем по потолкам.
      if (b.hero && typeof b.hero === 'object'){
        const h = heroInit(pl);
        if (typeof b.hero.cls === 'string' && HERO_CLASSES_SRV[b.hero.cls]) h.cls = b.hero.cls;
        // уровень героя не обгоняет бюджетный прогресс pl.heroLvl (5/час, первый sync — по факту)
        const maxHLvl = Math.min(HERO_MAX_LVL, pl.heroLvl || 1);
        h.lvl = Math.min(clampInt(b.hero.lvl, 1, HERO_MAX_LVL), maxHLvl);
        h.xp = clampInt(b.hero.xp, 0, Math.max(0, heroXpNeed(h.lvl) - 1));
        h.sp = clampInt(b.hero.sp, 0, h.lvl);
        h.legacy = clampInt(b.hero.legacy, 0, Math.max(0, Math.min(HERO_LEGACY_MAX, h.lvl - 99)));
        h.artifacts = clampInt(b.hero.artifacts, 0, Math.min(HERO_ART_MAX, h.lvl));
        h.potions = clampInt(b.hero.potions, 0, HERO_POT_MAX);
        if (b.hero.stats && typeof b.hero.stats === 'object')
          for (const k of ['hp', 'atk', 'def', 'crit', 'critdmg']) h.stats[k] = clampInt(b.hero.stats[k], 0, 100);
        if (b.hero.tal && typeof b.hero.tal === 'object')
          for (const id of HERO_TALENTS) h.tal[id] = clampInt(b.hero.tal[id], 0, HERO_TALENT_MAX);
        h.hp = clampInt(b.hero.hp, 0, 1000000);
        if (b.hero.skills && typeof b.hero.skills === 'object')
          for (const id in SKILL_IDS_SRV) h.skills[id] = clampInt(b.hero.skills[id], 0, 3);
        if (b.hero.ultLvl && typeof b.hero.ultLvl === 'object')
          for (const c in HERO_CLASSES_SRV) h.ultLvl[c] = clampInt(b.hero.ultLvl[c], 0, 3);
        if (b.hero.orders && typeof b.hero.orders === 'object')
          for (const id of ORDERS_SRV) h.orders[id] = clampInt(b.hero.orders[id], 0, 3);
        if (b.hero.equip && typeof b.hero.equip === 'object')
          {
            eliteNorm(pl);
            for (const slot of ['weapon','armor','amulet','ring','helm','boots','shield','cloak']){
              const v = b.hero.equip[slot];
              // надеть можно только реально добытый артефакт и в его слот
              const okItem = (typeof v === 'string' && ELITE_SRV[v] && pl.elite.indexOf(v) >= 0);
              h.equip[slot] = okItem ? v : null;
            }
          }
        heroInit(pl);
      }
      // даже если клиент не прислал героя — уровень не обгоняет бюджетный pl.heroLvl
      {
        const h2 = heroInit(pl);
        const capLvl = Math.min(HERO_MAX_LVL, pl.heroLvl || 1);
        if (h2.lvl > capLvl) h2.lvl = capLvl;
      }
      // репутация может уходить и в минус (набеги, события) и возвращаться вверх
      pl.rep = clampInt(b.rep, -100, 100);
      // фракция и активный спутник — для зеркальной добычи (cityRate)
      const FAC_OK = { templars: 1, ibero: 1, rhine: 1 };
      if (b.faction && FAC_OK[b.faction]) pl.faction = b.faction;
      if (typeof b.comp === 'string' && b.comp) pl.comp = (b.comp === 'gnome' ? 'gnome' : b.comp.slice(0, 16));
      else if (b.comp === null) pl.comp = null;
      // состав войска по типам (сила отрядов каждого типа) — нужен для контр-множителей
      if (b.army && typeof b.army === 'object'){
        // Состав и ранги пришли от клиента — проверяем по СВОЕМУ городу (дома/казармы)
        // и сами считаем armyP для контр-множителей; присылаемому armyP не верим.
        const maxRank = Math.min(UNIT_RANK_MAX, Math.max(1, townLvlOf(pl, 'barracks') * 2));
        const rk = {};
        for (const k of UNIT_KEYS){
          let r = 1;
          if (b.armyRank && typeof b.armyRank === 'object') r = clampInt(b.armyRank[k], 1, UNIT_RANK_MAX);
          else if (pl.armyRank && pl.armyRank[k]) r = clampInt(pl.armyRank[k], 1, UNIT_RANK_MAX);
          rk[k] = Math.max(1, Math.min(maxRank, r));
        }
        const cap = armyCapOf(pl);
        const cnt = {}; let total = 0;
        for (const k of UNIT_KEYS){ cnt[k] = clampInt(b.army[k], 0, 1000000); total += cnt[k]; }
        if (total > cap){
          const k0 = cap / Math.max(1, total);
          for (const k of UNIT_KEYS) cnt[k] = Math.floor(cnt[k] * k0);
        }
        pl.army = cnt; pl.armyRank = rk;
        const ap = {};
        for (const k of UNIT_KEYS) ap[k] = cnt[k] * unitPowSrv(k, rk[k]);
        pl.armyP = ap;
      } else if (b.armyP && typeof b.armyP === 'object') {
        pl.armyP = normArmyP(b.armyP);
      }
      // таланты героя: бонусы к добыче (доли по ресурсам) и сокращение времени стройки
      if (b.talProd && typeof b.talProd === 'object'){
        const tp = {};
        for (const r of ['wood', 'stone', 'food', 'gold']) tp[r] = Math.min(0.8, Math.max(0, Number(b.talProd[r]) || 0));
        pl.talProd = tp;
      }
      if (b.talBuild != null) pl.talBuild = Math.min(0.5, Math.max(0, Number(b.talBuild) || 0));
      // Дукаты клиенту больше не доверяем: только подтверждённые платежи
      // (вебхук ЮKassa / settleDonatePending).
      // боевые поля — перезаписываются (нужны для честного PvP)
      // Потери в PvP копятся в долг армии (armyDebt): клиент присылает прежнюю
      // силу, а сервер вычитает из неё уже потерянное в бою — иначе потери
      // стирались бы следующим же sync.
      const prevPower = pl.armyPower || 0;
      let reportedPower = clampInt(b.armyPower, 0, 1e9);
      if (reportedPower > prevPower && (pl.armyDebt || 0) > 0) {
        // клиент ещё не знает о потерях — вычитаем их из присланной силы
        reportedPower = Math.max(0, reportedPower - clampInt(pl.armyDebt, 0, 1e9));
      }
      if (reportedPower > prevPower){
        // Рост силы армии — только в пределах бюджета часа (скрипт не может одним
        // запросом объявить армию силой 1e9)
        const inc = reportedPower - prevPower;
        const lim = Math.max(20000, Math.round(prevPower * 2));
        pl.armyPower = (FIRST_SYNC && reportedPower <= 5000000) || budgetOk(pl, 'power', inc, lim, 3600000) ? reportedPower : prevPower;
      } else {
        pl.armyPower = reportedPower;   // потери/уменьшение — принимаем
      }
      delete pl.armyDebt;
      if (b.army && typeof b.army === 'object'){
        // Потолок силы: состав × максимальные бонусы (репутация ±20%, фракция, прочее ≤ ×2.6)
        const baseP = armyPSum(pl.armyP) + specPowerOf(pl.units || {});
        const multP = (1 + clampInt(pl.rep, -100, 100) / 500) * (pl.faction === 'templars' ? 1.15 : 1) * 2.6;
        const capPow = Math.round(baseP * multP);
        if ((pl.armyPower || 0) > capPow) pl.armyPower = capPow;
      }
      // Стены города: если сервер знает постройки (pl.town.cells) — уровень башен
      // берём оттуда и не доверяем присланному числу; иначе — из sync (старый город).
      pl.wall = hasTownCells(pl) ? wallLevelOf(pl) : clampInt(b.wall, 0, 100);
      // Очереди стройки: сколько открыто (1..4). Покупка за дукаты живёт на клиенте,
      // как и сам баланс дукатов, поэтому число приходит в sync.
      if (b.buildSlots != null){
        const tc = cityInit(pl);
        const want = clampInt(b.buildSlots, 1, 4) || 1;
        const have = clampInt(tc.buildSlots || 1, 1, 4) || 1;
        if (want > have){
          // каждая следующая очередь — по одной и по серверной цене (дукаты берём из pl)
          let slots = have, duk = pl.ducats || 0;
          const price = { 2: 100, 3: 500, 4: 1000 };
          while (slots < want){
            const cst = price[slots + 1] || 1000;
            if (duk < cst) break;
            duk -= cst; slots++;
          }
          pl.ducats = duk;
          tc.buildSlots = slots;
        } else {
          tc.buildSlots = want;
        }
      }
      // КАПИТАЛ: золото и провизия больше не приходят от клиента —
      // их ведёт серверная экономика (этап 2).
      const city = cityTick(pl, Date.now());
      pl.gold = Math.floor(city.res.gold);
      pl.food = Math.floor(city.res.food);
      pl.armyPowerFromCity = 0;
      {
        const wantShield = clampInt(b.shieldUntil, 0, Date.now() + 24*3600000);
        const curShield = pl.shieldUntil || 0;
        if (wantShield > curShield){
          if (budgetOk(pl, 'shield', 1, 2, 86400000)) pl.shieldUntil = wantShield;
        } else {
          pl.shieldUntil = wantShield;
        }
      }
      // Членство в альянсе ведёт сервер (create/join/leave/accept/kick), а не клиент.
      // Имя из sync принимаем ТОЛЬКО если такой альянс существует и город в нём
      // (или набор открыт) — иначе устаревшая строка в localStorage воскрешала
      // «фантомный» альянс и меню отвечало «Альянс не найден».
      if (b.alliance) {
        const an = validName(b.alliance);
        const al0 = an ? alliances[keyOf(an)] : null;
        if (al0 && (al0.open || (al0.members || []).indexOf(k) >= 0)) pl.alliance = al0.name;
      }
      // перенос при переименовании: рейтинги с старой записи переезжают на новую
      if (b.renameFrom){
        const oldK = keyOf(String(b.renameFrom).slice(0, 20));
        const old = (oldK && oldK !== k) ? players[oldK] : null;
        // Перенос прогресса разрешён только владельцу старого имени.
        // Иначе это угон: раньше любой мог забрать чужой город переименованием.
        const mayTakeOld = old && (!old.secret || ownerOk(req, old));
        const mayMergeInto = !prev || !prev.secret || ownerOk(req, prev);
        if (old && mayTakeOld && mayMergeInto){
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
        } else if (old){
          console.warn('⚠ отклонён перенос чужого города: ' + oldK + ' → ' + k);
          return send(res, 403, { error: 'Этот город принадлежит другому устройству', code: 'not_owner' });
        }
      }
      await settleDonatePending();
      // дукаты и кристаллы: баланс ведёт сервер (ускорение стройки тратит их на сервере).
      // К присланному клиентом балансу добавляем ещё не увиденные им начисления ЮKassa —
      // иначе оплата терялась бы, если sync обогнал выданный grant.
      const dsSeen = clampInt(b.donateSeen, 0, 1e15) || 0;
      const unseenGrant = Object.values(donateDone)
        .filter(g => g.city === pl.city && g.ts > dsSeen)
        .reduce((s, g) => s + (g.ducats || 0), 0);
      {
        const wantDuk = clampInt(b.dukats, 0, 1e7) + unseenGrant;
        const prevDuk = pl.ducats || 0;
        if (wantDuk > prevDuk){
          const inc = wantDuk - prevDuk;
          pl.ducats = (FIRST_SYNC && wantDuk <= 50000) || budgetOk(pl, 'dukats', inc, 3000, 3600000) ? wantDuk : prevDuk;
        } else pl.ducats = wantDuk;       // траты клиента принимаем
        const wantGems = clampInt(b.gems, 0, 1e8);
        const prevGems = pl.gems || 0;
        if (wantGems > prevGems){
          const incG = wantGems - prevGems;
          pl.gems = (FIRST_SYNC && wantGems <= 5000) || budgetOk(pl, 'gems', incG, 60, 3600000) ? wantGems : prevGems;
        } else pl.gems = wantGems;
      }
      // Админские выдачи (панель админа): пока клиент не получил новое значение в saved,
      // его sync с меньшим числом не затирает выданное (дукаты/кристаллы/сила армии/золото/еда).
      if (pl.adminKeep && typeof pl.adminKeep === 'object'){
        const K = pl.adminKeep;
        if (K.ducats > 0){ if ((pl.ducats || 0) >= K.ducats) delete K.ducats; else pl.ducats = K.ducats; }
        if (K.gems > 0){ if ((pl.gems || 0) >= K.gems) delete K.gems; else pl.gems = K.gems; }
        if (K.armyPower > 0){ if ((pl.armyPower || 0) >= K.armyPower) delete K.armyPower; else pl.armyPower = Math.min(K.armyPower, 1e9); }
        if (K.gold > 0 || K.food > 0){
          const tK = cityInit(pl);
          if (K.gold > 0){
            if ((tK.res.gold || 0) >= K.gold) delete K.gold;
            else tK.res.gold = Math.min(cityCap(tK, 'gold', pl), K.gold);
            pl.gold = Math.floor(tK.res.gold || 0);
          }
          if (K.food > 0){
            if ((tK.res.food || 0) >= K.food) delete K.food;
            else tK.res.food = Math.min(cityCap(tK, 'food', pl), K.food);
            pl.food = Math.floor(tK.res.food || 0);
          }
        }
      }
      pl.updated = Date.now();
      players[k] = pl;
      savePlayers();
      return send(res, 200, { ok: true, name: 'Летопись Королевства', token: pl.secret,
        incoming: pl.incoming || null, lastRaid: pl.lastRaid || null,
        reinf: (pl.reinf && pl.reinf.length) ? pl.reinf : null,
        reinfOut: pl.reinfOut || null,
        lootIn: pl.lootIn || null,
        city: cityView(pl),
        saved: { gold: pl.gold || 0, food: pl.food || 0, ducats: pl.ducats || 0, gems: pl.gems || 0, heroLvl: pl.heroLvl || 1, dungeon: pl.dungeon || 1, wave: pl.wave || 0, rep: pl.rep || 0, endlessBest: pl.endlessBest || 0, wall: pl.wall || 0, shieldUntil: pl.shieldUntil || 0, alliance: pl.alliance || null, armyPower: pl.armyPower || 0,
          hero: (heroInit(pl), { lvl: pl.hero.lvl, xp: pl.hero.xp, cls: pl.hero.cls, sp: pl.hero.sp, legacy: pl.hero.legacy,
            atk: heroStatsOf(pl).atk, maxhp: heroStatsOf(pl).maxhp, defMul: heroStatsOf(pl).defMul,
            hp: ((() => { const hx = heroInit(pl); return hx.hp; })()) }) },
        ally: pl.alliance ? { name: pl.alliance, perks: allyPerksOf(pl.alliance), perkProg: allyProgressOf(pl.alliance), leader: (alliances[keyOf(pl.alliance)] || {}).leader || null, open: !!(alliances[keyOf(pl.alliance)] || {}).open } : null,
        units: (npcUnitsNorm(pl), bpNorm(pl), eliteNorm(pl), pl.units), merchant: !!pl.merchant, npcWins: pl.npcWins || 0,
        elite: pl.elite, eliteLvl: (eliteNorm(pl), pl.eliteLvl),
        heroes: (heroNorm(pl), pl.heroes), bossTop: pl.bossTop || 0,
        bp: pl.bp, bpHires: pl.bpHires, bpCfg: { parts: BP_PARTS, count: BP_HIRE_COUNT, perDay: BP_HIRES_PER_DAY },
        invites: (pl.invites && Object.keys(pl.invites).length) ? Object.keys(pl.invites).map(n => pl.invites[n]) : null,
        clientVersion: getClientVer(),
        donateGrant: (function(){ const ds = clampInt(b.donateSeen, 0, 1e15) || 0; const arr = Object.values(donateDone).filter(g => g.city === pl.city && g.ts > ds); return arr.length ? arr.map(g => ({ ts: g.ts, ducats: g.ducats })) : null; })() });
    }
    if (req.method === 'GET' && p === '/api/leaderboard'){
      // Только публичные поля: раньше здесь утекали pass, salt и token всех игроков
      const arr = Object.values(players).filter(x => !x.banned)
        .sort((a, b) => (b.heroLvl - a.heroLvl) || (b.dungeon - a.dungeon) || (b.endlessBest - a.endlessBest))
        .slice(0, 50)
        .map(x => ({ city: x.city, heroLvl: x.heroLvl || 1, dungeon: x.dungeon || 1,
          endlessBest: x.endlessBest || 0, wave: x.wave || 0,
          alliance: x.alliance || null, lastSeen: x.lastSeen || 0 }));
      return send(res, 200, { players: arr });
    }
    if (req.method === 'POST' && p === '/api/register'){
      if (!rateLimit(req, 'register', 10, 60000)) return send(res, 429, { error: 'Слишком часто — попробуйте позже' });
      const b = await body(req);
      const cityName = validName(b.city);
      if (!cityName || !b.password || String(b.password).length < 6)
        return send(res, 400, { error: 'Имя города (2–20 символов, без разметки) и пароль от 6 символов' });
      const k = keyOf(cityName);
      if (players[k] && players[k].pass) return send(res, 409, { error: 'Город уже зарегистрирован' });
      const salt = crypto.randomBytes(8).toString('hex');
      players[k] = Object.assign(players[k] || emptyPlayer(b.city), {
        pass: crypto.scryptSync(String(b.password), salt, 32).toString('hex'),
        salt: salt,
        token: crypto.randomBytes(16).toString('hex')
      });
      savePlayers();
      pushChat('', '🏰 «' + b.city + '» основан на глобальной карте!', true);
      return send(res, 200, { ok: true, token: players[k].token });
    }
    if (req.method === 'POST' && p === '/api/login'){
      if (!rateLimit(req, 'login', 10, 60000)) return send(res, 429, { error: 'Слишком много попыток — подождите минуту' });
      const b = await body(req);
      const pl = players[keyOf(String(b.city || ''))];
      const given = (pl && pl.pass) ? Buffer.from(crypto.scryptSync(String(b.password || ''), pl.salt, pl.pass.length / 2).toString('hex')) : null;
      const stored = pl && pl.pass ? Buffer.from(pl.pass) : null;
      if (!given || !stored || given.length !== stored.length || !crypto.timingSafeEqual(given, stored))
        return send(res, 401, { error: 'Неверное имя города или пароль' });
      pl.token = crypto.randomBytes(16).toString('hex');
      savePlayers();
      return send(res, 200, { ok: true, token: pl.token });
    }
    if (req.method === 'POST' && p === '/api/donate'){
      const b = await body(req);
      const pack = PACKS[b.pack];
      if (!pack) return send(res, 400, { error: 'Неизвестный набор' });
      // Тестовый режим: только когда ЮKassa выключена И админ явно разрешил
      // GA_ALLOW_TEST_DONATE=1. Иначе любой мог начислить себе дукаты.
      if (YK_ON) return send(res, 403, { error: 'Тестовое начисление отключено: оплата только через платёжную страницу ЮKassa' });
      if (!ALLOW_TEST_DONATE) return send(res, 403, { error: 'Тестовые начисления выключены на сервере' });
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
      // платёж на город может создать только его устройство (токен из sync)
      if (pl.secret && !ownerOk(req, pl)){ denyOwner(res); return; }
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
    // ---------- уведомления ЮKassa ----------
    // Проверка адреса (браузер/ЮKassa) — отвечаем 200 даже без ключей.
    if ((req.method === 'GET' || req.method === 'HEAD') && (p === '/api/yk-webhook' || p === '/api/yk-health')){
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
      return res.end(req.method === 'HEAD' ? '' : 'ok');
    }
    if (req.method === 'POST' && p === '/api/yk-webhook'){
      let b = {};
      try { b = await body(req); } catch(e){ b = {}; }
      if (!YK_ON){
        console.log('⚠ yk-webhook: ЮKassa не настроена (нет YK_SHOP_ID / YK_SECRET_KEY)');
        return send(res, 200, { ok: true, note: 'payments off' });
      }
      // Отвечаем сразу: ЮKassa ждёт 200 за считанные секунды, иначе считает адрес недоступным.
      send(res, 200, { ok: true });
      if (b && b.event === 'payment.succeeded' && b.object && b.object.id){
        processYkWebhook(String(b.object.id)).catch(e => console.log('⚠ yk-webhook:', (e && e.message) || e));
      }
      return;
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
      if (!ownerGuard(res, req, pl)) return;
      if (!rateLimit(req, 'chat', 40, 60000)) return send(res, 429, { error: 'Слишком много сообщений' });
      const now = Date.now();
      if (now - (rateChat[k] || 0) < 3000) return send(res, 429, { error: 'Слишком часто — подождите пару секунд' });
      rateChat[k] = now;
      const text = String(b.text || '').trim();
      if (!text) return send(res, 400, { error: 'Пустое сообщение' });
      pushChat(pl.city, text, false, pl.alliance || null);
      return send(res, 200, { ok: true });
    }

    // ---------- глобальная карта и PvP ----------
    // ---------- подземелье: бой считает сервер (сессия в pl.dungeonRun) ----------
    if (p === '/api/dungeon/start' && req.method === 'POST'){
      const b = await body(req);
      const name = validName(b.city);
      if (!name) return send(res, 400, { error: 'Не указан город' });
      const k = keyOf(name), pl = players[k];
      if (!pl) return send(res, 404, { error: 'Город не найден' });
      if (pl.banned) return send(res, 403, { error: 'Город забанен' });
      if (!ownerGuard(res, req, pl)) return;
      if (!rateLimit(req, 'dunstart:' + k, 30, 10000)) return send(res, 429, { error: 'Слишком часто' });
      const h = heroInit(pl);
      if (!h.cls) return send(res, 400, { error: 'Сначала выберите класс героя' });
      const floor = clampInt(b.floor, 1, 500);
      if (floor < 1 || floor > (pl.dungeon || 1)) return send(res, 400, { error: 'Этот этаж ещё закрыт' });
      const mx = heroStatsOf(pl).maxhp, hp = heroHpSrv(pl);
      if (hp < Math.round(mx * 0.5)) return send(res, 400, { error: 'Герой не готов — нужно хотя бы 50% здоровья' });
      const D = { floor: floor, stage: 1, stages: 3,
        hero: { hp: hp, skill_cd: 0, cds: {}, shield: 1.0, shield_turns: 0 },
        enemy: makeEnemySrv(floor, 1), ult: 0, rage_mul: 0, rage_turns: 0,
        ord: { warcry: 1, shield: 1, second: 1 }, warcry_turns: 0, warcry_mul: 1.0, oshield_turns: 0, oshield_mul: 1.0,
        atk_mul: 1.0, dmg_mul: 1.0, over: false, result: '',
        rngState: ((Date.now() & 0x7fffffff) ^ ((Math.random() * 0x7fffffff) | 0)) | 0 };
      pl.dungeonRun = D;
      savePlayers();
      return send(res, 200, { ok: true, state: dungeonStateView(pl, D),
        lines: ['⚔ Этаж ' + floor + ': ' + D.enemy.n + ' (' + D.enemy.hp + ' HP, атака ' + D.enemy.atk + ')'] });
    }
    if (p === '/api/dungeon/act' && req.method === 'POST'){
      const b = await body(req);
      const name = validName(b.city);
      if (!name) return send(res, 400, { error: 'Не указан город' });
      const k = keyOf(name), pl = players[k];
      if (!pl) return send(res, 404, { error: 'Город не найден' });
      if (pl.banned) return send(res, 403, { error: 'Город забанен' });
      if (!ownerGuard(res, req, pl)) return;
      if (!rateLimit(req, 'dunact:' + k, 240, 60000)) return send(res, 429, { error: 'Слишком часто' });
      const D = pl.dungeonRun;
      if (!D) return send(res, 409, { error: 'Бой не начат', code: 'no_battle' });
      const actStr = String(b.action || '').slice(0, 24);
      const okAct = !actStr || SKILL_IDS_SRV[actStr] || ['__ult', '__potion', '__order:warcry', '__order:shield', '__order:second'].indexOf(actStr) >= 0;
      if (!okAct) return send(res, 400, { error: 'Неизвестное действие' });
      const R = dungeonAct(pl, D, actStr);
      const h = heroInit(pl), mx = heroStatsOf(pl).maxhp;
      if (D.over){
        h.hp = Math.max(1, Math.min(mx, D.hero.hp > 0 ? D.hero.hp : 1));
        delete pl.dungeonRun;
      } else {
        h.hp = Math.max(1, Math.min(mx, D.hero.hp));
      }
      savePlayers();
      return send(res, 200, { ok: true, lines: R.lines, result: R.result, reward: R.reward || null,
        state: D.over ? null : dungeonStateView(pl, D),
        hero: { lvl: h.lvl, xp: h.xp, sp: h.sp, hp: h.hp, atk: heroStatsOf(pl).atk, maxhp: mx } });
    }
    if (p === '/api/dungeon/abort' && req.method === 'POST'){
      const b = await body(req);
      const name = validName(b.city);
      if (!name) return send(res, 400, { error: 'Не указан город' });
      const k = keyOf(name), pl = players[k];
      if (!pl) return send(res, 404, { error: 'Город не найден' });
      if (!ownerGuard(res, req, pl)) return;
      if (pl.dungeonRun){
        const h = heroInit(pl);
        h.hp = Math.max(1, Math.min(heroStatsOf(pl).maxhp, (pl.dungeonRun.hero && pl.dungeonRun.hero.hp) || 1));
        delete pl.dungeonRun;
        savePlayers();
      }
      return send(res, 200, { ok: true });
    }

    // ---------- опыт героя: уровни/очки считает сервер ----------
    if (p === '/api/hero/xp' && req.method === 'POST'){
      const b = await body(req);
      const name = validName(b.city);
      if (!name) return send(res, 400, { error: 'Не указан город' });
      const k = keyOf(name), pl = players[k];
      if (!pl) return send(res, 404, { error: 'Город не найден' });
      if (pl.banned) return send(res, 403, { error: 'Город забанен' });
      if (!ownerGuard(res, req, pl)) return;
      if (!rateLimit(req, 'heroxp:' + k, 60, 10000)) return send(res, 429, { error: 'Слишком часто' });
      const add = clampInt(b.xp, 0, 5000);
      if (add <= 0) return send(res, 400, { error: 'Некорректный опыт' });
      if (!budgetOk(pl, 'heroxp', add, 6000, 3600000))
        return send(res, 429, { error: 'Часовой лимит опыта исчерпан — попробуйте позже' });
      const h = heroInit(pl);
      h.xp += add;
      let ups = 0;
      while (h.lvl < HERO_MAX_LVL && h.xp >= heroXpNeed(h.lvl)){
        h.xp -= heroXpNeed(h.lvl); h.lvl += 1; h.sp += 1; ups += 1;
      }
      if (h.lvl >= HERO_MAX_LVL){
        const need = heroXpNeed(HERO_MAX_LVL);
        const lg = Math.floor(h.xp / need);
        if (lg > 0){
          h.legacy = Math.min(HERO_LEGACY_MAX, (h.legacy || 0) + lg);
          h.xp -= lg * need;
        }
      }
      heroInit(pl);
      pl.heroLvl = Math.max(pl.heroLvl || 1, h.lvl);
      savePlayers();
      const st = heroStatsOf(pl);
      return send(res, 200, { ok: true, lvl: h.lvl, xp: h.xp, sp: h.sp, legacy: h.legacy,
        levelUps: ups, need: heroXpNeed(Math.min(h.lvl, HERO_MAX_LVL)), atk: st.atk, maxhp: st.maxhp, defMul: st.defMul });
    }

    // ---------- найм и грейд войск: проверяет и списывает сервер ----------
    if (p === '/api/army/hire' && req.method === 'POST'){
      const b = await body(req);
      const name = validName(b.city);
      if (!name) return send(res, 400, { error: 'Не указан город' });
      const k = keyOf(name), pl = players[k];
      if (!pl) return send(res, 404, { error: 'Город не найден' });
      if (pl.banned) return send(res, 403, { error: 'Город забанен' });
      if (!ownerGuard(res, req, pl)) return;
      if (!rateLimit(req, 'armyhire:' + k, 60, 10000)) return send(res, 429, { error: 'Слишком часто' });
      const unit = String(b.unit || '');
      if (!UNIT_SRV[unit]) return send(res, 400, { error: 'Неизвестный тип войск' });
      const t = cityTick(pl, Date.now());
      const bar = townLvlOf(pl, 'barracks');
      if (!bar) return send(res, 400, { error: 'Постройте казармы' });
      if (bar < (UNIT_REQ_SRV[unit] || 1)) return send(res, 400, { error: 'Нужны казармы ур.' + UNIT_REQ_SRV[unit] + ' и выше' });
      const cost = UNIT_COST_SRV[unit];
      armyInit(pl); npcUnitsNorm(pl);
      let cur = 0;
      for (const kk of UNIT_KEYS) cur += pl.army[kk] || 0;
      for (const kk in (pl.units || {})) cur += pl.units[kk] || 0;
      const canByCap = Math.max(0, armyCapOf(pl) - cur);
      let canByRes = Infinity;
      for (const r in cost) canByRes = Math.min(canByRes, Math.floor((t.res[r] || 0) / cost[r]));
      const n = Math.min(clampInt(b.count, 1, 10000), canByCap, canByRes);
      if (n <= 0){
        if (canByCap <= 0) return send(res, 400, { error: 'Предел войска достигнут — постройте дома или улучшите казармы', res: floorRes(t.res) });
        return send(res, 400, { error: 'Не хватает средств', res: floorRes(t.res) });
      }
      for (const r in cost) t.res[r] = Math.max(0, (t.res[r] || 0) - cost[r] * n);
      pl.army[unit] = (pl.army[unit] || 0) + n;
      armyRecountP(pl, unit);
      pl.gold = Math.floor(t.res.gold || 0); pl.food = Math.floor(t.res.food || 0);
      savePlayers();
      return send(res, 200, { ok: true, hired: n, unit: unit, army: pl.army, armyRank: pl.armyRank, armyP: pl.armyP, res: floorRes(t.res) });
    }
    if (p === '/api/army/upgrade' && req.method === 'POST'){
      const b = await body(req);
      const name = validName(b.city);
      if (!name) return send(res, 400, { error: 'Не указан город' });
      const k = keyOf(name), pl = players[k];
      if (!pl) return send(res, 404, { error: 'Город не найден' });
      if (pl.banned) return send(res, 403, { error: 'Город забанен' });
      if (!ownerGuard(res, req, pl)) return;
      if (!rateLimit(req, 'armyup:' + k, 60, 10000)) return send(res, 429, { error: 'Слишком часто' });
      const unit = String(b.unit || '');
      if (!UNIT_SRV[unit]) return send(res, 400, { error: 'Неизвестный тип войск' });
      const t = cityTick(pl, Date.now());
      const bar = townLvlOf(pl, 'barracks');
      if (!bar) return send(res, 400, { error: 'Постройте казармы' });
      armyInit(pl);
      const lv = clampInt(pl.armyRank[unit] || 1, 1, UNIT_RANK_MAX);
      if (lv >= UNIT_RANK_MAX) return send(res, 400, { error: 'Максимальный ранг достигнут' });
      const maxRank = Math.min(UNIT_RANK_MAX, Math.max(1, bar * 2));
      if (lv >= maxRank) return send(res, 400, { error: 'Для следующего ранга нужны казармы ур.' + Math.ceil((lv + 1) / 2) });
      const cost = { gold: 250 * lv, food: 60 * lv };
      for (const r in cost) if ((t.res[r] || 0) + 1e-6 < cost[r]) return send(res, 400, { error: 'Не хватает средств на грейд', res: floorRes(t.res) });
      for (const r in cost) t.res[r] = Math.max(0, (t.res[r] || 0) - cost[r]);
      pl.armyRank[unit] = lv + 1;
      armyRecountP(pl, unit);
      pl.gold = Math.floor(t.res.gold || 0); pl.food = Math.floor(t.res.food || 0);
      savePlayers();
      return send(res, 200, { ok: true, unit: unit, rank: lv + 1, rankFrom: lv, army: pl.army, armyRank: pl.armyRank, armyP: pl.armyP, res: floorRes(t.res) });
    }

    // ---------- награды клиента (подземелья, квесты) ----------
    if (p === '/api/econ/grant' && req.method === 'POST'){
      const b = await body(req);
      const name = validName(b.city);
      if (!name) return send(res, 400, { error: 'Не указан город' });
      const pl = players[keyOf(name)];
      if (!pl) return send(res, 404, { error: 'Город не найден' });
      if (!ownerGuard(res, req, pl)) return;
      if (!rateLimit(req, 'grant:' + keyOf(name), 20, 10000)) return send(res, 429, { error: 'Слишком часто' });
      const t = cityTick(pl, Date.now());
      let total = 0, applied = {};
      if (!pl.budget || typeof pl.budget !== 'object') pl.budget = {};
      let budgetLeft = GRANT_BUDGET_HOUR;
      {
        const nowG = Date.now();
        const arr = (pl.budget.grant || []).filter(x => x && nowG - x.t < 3600000);
        budgetLeft = Math.max(0, GRANT_BUDGET_HOUR - arr.reduce((a, x) => a + x.n, 0));
      }
      if (budgetLeft <= 0)
        return send(res, 429, { error: 'Часовой лимит наград исчерпан — попробуйте позже', res: floorRes(t.res) });
      for (const k of ['wood', 'stone', 'food', 'gold']){
        let n = clampInt(b[k], 0, 8000);
        if (!n) continue;
        total += n;
        if (total > 12000) n = Math.max(0, n - (total - 12000));
        if (total > budgetLeft) n = Math.max(0, n - (total - budgetLeft));
        if (!n) continue;
        t.res[k] = Math.min(cityCap(t, k), (t.res[k] || 0) + n);
        applied[k] = n;
      }
      {
        const appliedTotal = Object.values(applied).reduce((a, x) => a + x, 0);
        if (appliedTotal > 0){
          const nowG2 = Date.now();
          const arr = (pl.budget.grant || []).filter(x => x && nowG2 - x.t < 3600000);
          arr.push({ t: nowG2, n: appliedTotal });
          pl.budget.grant = arr;
        }
      }
      pl.gold = Math.floor(t.res.gold || 0);
      pl.food = Math.floor(t.res.food || 0);
      savePlayers();
      // отдаём целыми: клиент кладёт эти числа прямо в S.res
      const resOut = { wood: Math.floor(t.res.wood || 0), stone: Math.floor(t.res.stone || 0),
                       food: Math.floor(t.res.food || 0), gold: Math.floor(t.res.gold || 0) };
      return send(res, 200, { ok: true, applied: applied, res: resOut });
    }

    // ---------- списание ресурсов (найм, грейды, зелья, походы, события) ----------
    // Клиент больше не тратит «локальные» ресурсы: платит сервер, из городской казны.
    if (p === '/api/econ/spend' && req.method === 'POST'){
      const b = await body(req);
      const name = validName(b.city);
      if (!name) return send(res, 400, { error: 'Не указан город' });
      const pl = players[keyOf(name)];
      if (!pl) return send(res, 404, { error: 'Город не найден' });
      if (pl.banned) return send(res, 403, { error: 'Город забанен' });
      if (!ownerGuard(res, req, pl)) return;
      if (!rateLimit(req, 'spend:' + keyOf(name), 120, 10000)) return send(res, 429, { error: 'Слишком часто' });
      const t = cityTick(pl, Date.now());
      const cost = {};
      for (const k of ['wood', 'stone', 'food', 'gold']){
        const raw = Number(b[k] || 0);
        if (!isFinite(raw) || raw < 0) return send(res, 400, { error: 'Некорректное количество ресурсов' });
        const n = Math.min(1e6, Math.round(raw));
        if (n > 0) cost[k] = n;
      }
      if (!Object.keys(cost).length) return send(res, 200, { ok: true, res: floorRes(t.res) });
      for (const k of Object.keys(cost)){
        if ((t.res[k] || 0) + 1e-6 < cost[k])
          return send(res, 400, { error: 'Не хватает ресурсов: ' + (ECON_RES.includes(k) ? ({wood:'дерева',stone:'камня',food:'провизии',gold:'золота'}[k]) : k), res: floorRes(t.res) });
      }
      for (const k of Object.keys(cost)) t.res[k] = Math.max(0, (t.res[k] || 0) - cost[k]);
      pl.gold = Math.floor(t.res.gold || 0);
      pl.food = Math.floor(t.res.food || 0);
      savePlayers();
      return send(res, 200, { ok: true, spent: cost, res: floorRes(t.res) });
    }

    // ---------- облачное сохранение прогресса ----------
    if (p === '/api/save'){
      const q = new URL(req.url, 'http://x');
      const b = (req.method === 'POST') ? await body(req) : {};
      const name = validName(req.method === 'POST' ? b.city : q.searchParams.get('city'));
      if (!name) return send(res, 400, { error: 'Не указан город' });
      const pl = players[keyOf(name)];
      if (!pl) return send(res, 404, { error: 'Город не найден — сначала подключитесь' });
      if (!ownerGuard(res, req, pl)) return;
      const dir = path.join(DATA_DIR, 'saves');
      const file = path.join(dir, keyOf(name) + '.json');
      if (req.method === 'POST'){
        const data = (typeof b.data === 'string') ? b.data : JSON.stringify(b.data || {});
        if (data.length > 600000) return send(res, 413, { error: 'Слишком большое сохранение' });
        try { JSON.parse(data); } catch(e){ return send(res, 400, { error: 'Это не JSON' }); }
        fs.mkdirSync(dir, { recursive: true });
        const tmp = file + '.tmp';
        fs.writeFileSync(tmp, data);
        fs.renameSync(tmp, file);
        return send(res, 200, { ok: true, bytes: data.length, at: Date.now() });
      }
      if (!fs.existsSync(file)) return send(res, 404, { error: 'На сервере нет сохранения для этого города' });
      return send(res, 200, { ok: true, data: fs.readFileSync(file, 'utf8'), at: fs.statSync(file).mtimeMs });
    }

    // ---------- этап 2b: город на сервере ----------
    if (p === '/api/city' || p === '/api/city/build' || p === '/api/econ' || p === '/api/econ/build'){
      const b = (req.method === 'POST') ? await body(req) : {};
      const cityName = req.method === 'POST'
        ? validName(b.city)
        : validName(new URL(req.url, 'http://x').searchParams.get('city'));
      if (!cityName) return send(res, 400, { error: 'Не указан город' });
      const k = keyOf(cityName);
      const pl = players[k];
      if (!pl) return send(res, 404, { error: 'Город не найден — сначала подключитесь к серверу' });
      if (pl.banned) return send(res, 403, { error: 'Город забанен' });
      if (!ownerGuard(res, req, pl)) return;

      const isBuild = /build$/.test(p);
      if (!isBuild){
        // cityView двигает тик: могла завершиться стройка — сохраняем результат
        const cv = cityView(pl);
        savePlayers();
        return send(res, 200, { ok: true, city: cv });
      }

      if (!rateLimit(req, 'citybuild', 30, 60000)) return send(res, 429, { error: 'Слишком часто' });
      const r = cityBuild(pl, b.c, b.r, String(b.type || ''));
      if (r.error) return send(res, 400, r);
      pl.gold = Math.floor(pl.town.res.gold);
      pl.food = Math.floor(pl.town.res.food);
      savePlayers();
      return send(res, 200, { ok: true, city: cityView(pl) });
    }

    // ---------- ускорение стройки за дукаты/кристаллы (очередь живёт на сервере) ----------
    if (p === '/api/city/speedup' && req.method === 'POST'){
      const b = await body(req);
      const name = validName(b.city);
      if (!name) return send(res, 400, { error: 'Не указан город' });
      const k = keyOf(name);
      const pl = players[k];
      if (!pl) return send(res, 404, { error: 'Город не найден — сначала подключитесь' });
      if (pl.banned) return send(res, 403, { error: 'Город забанен' });
      if (!ownerGuard(res, req, pl)) return;
      if (!rateLimit(req, 'speedup:' + k, 30, 10000)) return send(res, 429, { error: 'Слишком часто' });
      const now = Date.now();
      // Баланс дукатов и кристаллов — только серверный. Значения из тела запроса
      // игнорируются: иначе ускорение было бы бесплатным (dukats: 9999999).
      {
        const dsSeen = clampInt(b.donateSeen, 0, 1e15) || 0;
        const unseenGrant = Object.values(donateDone)
          .filter(g => g.city === pl.city && g.ts > dsSeen)
          .reduce((s, g) => s + (g.ducats || 0), 0);
        if (unseenGrant) pl.ducats = (pl.ducats || 0) + unseenGrant;
      }
      const t = cityTick(pl, now);
      if (!t.queues.length){
        savePlayers();
        return send(res, 200, { ok: true, city: cityView(pl), ducats: pl.ducats || 0, gems: pl.gems || 0, cost: 0 });
      }
      // какую именно стройку ускоряем: клиент присылает клетку (idx), иначе первую
      let tq = t.queues[0];
      if (b.idx != null){
        const found = t.queues.find(q => (q.c + '_' + q.r) === String(b.idx));
        if (!found) return send(res, 404, { error: 'Эта стройка уже завершена', ducats: pl.ducats || 0, gems: pl.gems || 0 });
        tq = found;
      }
      const left = Math.max(0, tq.end - now);
      // Дукаты 🪙 — мгновенное завершение стройки целиком (speedDucats).
      // Кристаллы 💎 — только «подтолкнуть»: −1 час (или достроить, если осталось меньше
      // часа) по курсу 3 💎 за дукат-час (speedGems). Крупные стройки выгоднее докручивать
      // дукатами — кристаллы не могут заменить донат-валюту.
      const kind = (b.kind === 'gems') ? 'gems' : 'ducats';
      const price = kind === 'gems' ? speedGems(left, tq.target) : speedDucats(left, tq.target);
      if (kind === 'ducats'){
        if ((pl.ducats || 0) < price)
          return send(res, 400, { error: 'Нужно ' + price + ' дукатов 🪙 — пополните в лавке', ducats: pl.ducats || 0, gems: pl.gems || 0 });
        pl.ducats = (pl.ducats || 0) - price;
      } else {
        if ((pl.gems || 0) < price)
          return send(res, 400, { error: 'Нужно ' + price + ' кристаллов 💎', ducats: pl.ducats || 0, gems: pl.gems || 0 });
        pl.gems = (pl.gems || 0) - price;
      }
      const cut = kind === 'gems' ? Math.min(left, 3600000) : left;
      if (kind === 'ducats') tq.end = now;                        // достроит cityTick ниже
      else tq.end = Math.max(now, tq.end - 3600000);              // −1 час; если осталось меньше — закроется
      cityTick(pl, now);
      pl.gold = Math.floor(t.res.gold || 0);
      pl.food = Math.floor(t.res.food || 0);
      savePlayers();
      return send(res, 200, { ok: true, city: cityView(pl), ducats: pl.ducats || 0, gems: pl.gems || 0, cost: price, cut: cut });
    }

    // ---------- снос постройки: сервер удаляет клетку и возвращает 40% стоимости уровня ----------
    if (p === '/api/city/demolish' && req.method === 'POST'){
      const b = await body(req);
      const name = validName(b.city);
      if (!name) return send(res, 400, { error: 'Не указан город' });
      const k = keyOf(name);
      const pl = players[k];
      if (!pl) return send(res, 404, { error: 'Город не найден — сначала подключитесь' });
      if (pl.banned) return send(res, 403, { error: 'Город забанен' });
      if (!ownerGuard(res, req, pl)) return;
      if (!rateLimit(req, 'demolish:' + k, 30, 60000)) return send(res, 429, { error: 'Слишком часто' });
      const t = cityTick(pl, Date.now());
      const cc = Math.round(Number(b.c)), rr = Math.round(Number(b.r));
      const key = cc + '_' + rr;
      const cell = t.cells[key];
      if (!cell) return send(res, 404, { error: 'Здесь нет постройки' });
      if (cell.type === 'townhall') return send(res, 400, { error: 'Ратушу снести нельзя' });
      if (t.queues.some(q => q.c === cc && q.r === rr))
        return send(res, 400, { error: 'Здание сейчас строится или улучшается — дождитесь окончания работ' });
      const cost = cityCost(cell.type, cell.level) || {};
      const back = {};
      for (const r in cost){
        const v = Math.floor((cost[r] || 0) * 0.4);
        if (v > 0){ t.res[r] = Math.min(cityCap(t, r), (t.res[r] || 0) + v); back[r] = v; }
      }
      delete t.cells[key];
      pl.gold = Math.floor(t.res.gold || 0);
      pl.food = Math.floor(t.res.food || 0);
      savePlayers();
      return send(res, 200, { ok: true, back: back, city: cityView(pl) });
    }

    // ---------- восстановление города на сервере из локального сейва ----------
    // Нужно, когда сервер потерял данные (перезапуск/передеплой без постоянного диска):
    // клиент-владелец присылает свои постройки, и сервер поднимает город заново
    // вместо того, чтобы отдавать пустую ратушу.
    if (p === '/api/city/restore' && req.method === 'POST'){
      const b = await body(req);
      const name = validName(b.city);
      if (!name) return send(res, 400, { error: 'Не указан город' });
      const k = keyOf(name);
      const pl = players[k];
      if (!pl) return send(res, 404, { error: 'Город не найден — сначала подключитесь' });
      if (pl.banned) return send(res, 403, { error: 'Город забанен' });
      if (!ownerGuard(res, req, pl)) return;
      if (!rateLimit(req, 'restore:' + k, 6, 60000)) return send(res, 429, { error: 'Слишком часто' });
      const t = cityInit(pl);
      let curN = 0;
      for (const ck in t.cells) if ((t.cells[ck].level || 1) > 0) curN++;
      if (curN > 1) return send(res, 409, { error: 'На сервере уже есть город — восстановление не нужно' });
      const src = (b.cells && typeof b.cells === 'object') ? b.cells : null;
      if (!src) return send(res, 400, { error: 'Нет данных города' });
      const keys = Object.keys(src);
      if (!keys.length || keys.length > 80) return send(res, 400, { error: 'Некорректный размер города' });
      const cells = {};
      let hasTh = false, thMax = 0, skipped = 0;
      // берём только клетки из планировки города (CITY_SLOTS) и с тем же типом здания
      for (const ck of keys){
        const m = /^(\d{1,2})_(\d{1,2})$/.exec(ck);
        if (!m) continue;
        const cc = +m[1], rr = +m[2];
        if (cc >= GRIDN || rr >= GRIDN) continue;
        const key = cc + '_' + rr;
        const c0 = src[ck] || {};
        const type = String(c0.type || '');
        if (!CITY_COST[type] || CITY_SLOTS[key] !== type){ skipped++; continue; }
        const lvl = clampInt(c0.level, 1, CITY_MAXLVL);
        cells[key] = { type: type, level: lvl };
        if (type === 'townhall'){ hasTh = true; thMax = Math.max(thMax, lvl); }
      }
      if (!hasTh) return send(res, 400, { error: 'В городе нет ратуши' });
      if (!Object.keys(cells).length) return send(res, 400, { error: 'Нет построек для восстановления' });
      // постройки не выше ратуши — даже в восстановленном из сейва городе
      for (const key in cells){
        const cl = cells[key];
        if (cl.type !== 'townhall' && cl.level > thMax) cl.level = thMax;
      }
      t.cells = cells;
      t.queues = [];
      t.q = null;
      // активные стройки из локального сейва (если успели начать до потери данных)
      const nowR = Date.now();
      const maxQ = Math.max(1, Math.min(4, clampInt(b.buildSlots, 1, 4) || 1));
      if (Array.isArray(b.queues)){
        for (const q0 of b.queues.slice(0, maxQ)){
          if (!q0) continue;
          const mi = /^(\d{1,2})_(\d{1,2})$/.exec(String(q0.idx || ''));
          if (!mi) continue;
          const cc = +mi[1], rr = +mi[2], key = cc + '_' + rr, type = String(q0.type || '');
          if (CITY_SLOTS[key] !== type || !CITY_COST[type]) continue;
          let tgt = clampInt(q0.level, 1, CITY_MAXLVL);
          if (type !== 'townhall' && tgt > thMax) tgt = thMax;
          if (tgt < 1) continue;
          const secs = tgt <= 5 ? tgt * 60 : Math.min(604800, Math.round(300 * Math.pow(1.35, tgt - 5)));
          let e = Number(q0.end);
          if (!isFinite(e) || e < nowR) e = nowR + secs * 1000;      // срок не больше штатного
          e = Math.min(e, nowR + secs * 1000);
          if (t.queues.some(q => q.c === cc && q.r === rr)) continue;
          t.queues.push({ c: cc, r: rr, type: type, target: tgt, end: e });
        }
        t.q = t.queues[0] || null;
      }
      // казна и очереди стройки из локального сейва (обрезаем по вместимости складов)
      if (b.res && typeof b.res === 'object'){
        for (const r of ['wood', 'stone', 'food', 'gold']){
          const v = clampInt(Math.round(Number(b.res[r]) || 0), 0, 1e9);
          t.res[r] = Math.min(cityCap(t, r), v);
        }
      }
      if (b.buildSlots != null) t.buildSlots = clampInt(b.buildSlots, 1, 4) || 1;
      cityTick(pl, Date.now());
      pl.gold = Math.floor(t.res.gold || 0);
      pl.food = Math.floor(t.res.food || 0);
      savePlayers();
      pushChat('', '♻ «' + pl.city + '» восстановил город на сервере после сброса данных', true);
      return send(res, 200, { ok: true, skipped: skipped, city: cityView(pl) });
    }

    if (req.method === 'GET' && p === '/api/map'){
      // Силу чужого гарнизона и стен карта показывает только после удачной разведки
      // (/api/scout). Себя игрок видит всегда; остальным эти поля не отдаём.
      const qc = keyOf(url.searchParams.get('city') || '');
      const rq = qc ? players[qc] : null;
      const viewer = (rq && ownerOk(req, rq)) ? rq : null;
      const now = Date.now();
      // необязательный вьюпорт /api/map?x0=&y0=&x1=&y1= — отдать только объекты внутри прямоугольника
      const vx0 = parseInt(url.searchParams.get('x0'), 10), vy0 = parseInt(url.searchParams.get('y0'), 10);
      const vx1 = parseInt(url.searchParams.get('x1'), 10), vy1 = parseInt(url.searchParams.get('y1'), 10);
      const hasView = isFinite(vx0) && isFinite(vy0) && isFinite(vx1) && isFinite(vy1);
      const inView = (x, y) => !hasView || (x >= vx0 && x <= vx1 && y >= vy0 && y <= vy1);
      const arr = Object.values(players).filter(x => !x.banned && inView(x.x, x.y)).map(x => {
        const k = keyOf(x.city);
        const own = !!viewer && k === keyOf(viewer.city);
        const sc = (viewer && viewer.scouted) ? viewer.scouted[k] : null;
        const fresh = !!(sc && (now - (sc.ts || 0) < 30 * 60000));
        const known = own || fresh;
        return {
          city: x.city, x: x.x, y: x.y, heroLvl: x.heroLvl,
          armyPower: known ? (own ? (x.armyPower || 0) : sc.armyPower) : null,
          armyShare: known ? (own ? armyShareOf(x.armyP) : (sc.armyShare || null)) : null,
          wall: known ? (own ? (x.wall || 1) : sc.wall) : null,
          scouted: !!sc, scoutedTs: sc ? (sc.ts || 0) : 0,
          dungeon: x.dungeon, endlessBest: x.endlessBest || 0,
          shieldUntil: x.shieldUntil || 0, alliance: x.alliance || null,
          lastSeen: x.lastSeen || 0
        };
      });
      const raidArr = Object.values(raids).filter(r => { const tpk = keyOf(r.target); const tp = players[tpk]; return !hasView || (tp && inView(tp.x, tp.y)); }).map(r => ({ id: r.id, target: r.target,
        initiator: r.initiator, members: r.members.map(m => m.city),
        count: r.members.length, max: RAID_MAX, end: r.end }));
      const me = viewer ? { x: viewer.x, y: viewer.y, alliance: viewer.alliance || null, moveAt: viewer.moveAt || 0, moveCd: MOVE_CD } : null;
      const payload = { cities: arr, raids: raidArr, world: { size: WORLD_SIZE, secPerCell: MARCH_SEC_PER_CELL, perkMax: ALLY_PERK_MAX }, me: me,
        npcs: NPCS.filter(n => inView(n.x, n.y)).map(n => npcInfo(n, viewer)), spec: SPEC_UNITS, merc: MERC_UNITS, bosses: BOSSES.filter(b => inView(b.x, b.y)).map(bossInfo) };
      // кэш ответа на 2.5 с (ключ — зритель + вьюпорт): одинаковый ответ не пересжимается каждый раз
      return sendCached(res, 200, 'map|' + qc + '|' + (viewer ? 'v' : '-') + '|' + (hasView ? (vx0 + ',' + vy0 + ',' + vx1 + ',' + vy1) : 'all'), payload, 2500);
    }
    // ---------- разведка чужого города ----------
    // Успех, если лагерь разведчиков разведчика не ниже, чем у цели. После удачи
    // сервер запоминает силу гарнизона и стен цели на 30 минут (см. /api/map).
    if (p === '/api/scout' && req.method === 'POST'){
      const b = await body(req);
      const ak = keyOf(b.city || ''), dk = keyOf(b.target || '');
      if (!ak || !dk) return send(res, 400, { error: 'Нужны имена городов' });
      if (ak === dk) return send(res, 400, { error: 'Свой город разведать нельзя' });
      const att = players[ak], def = players[dk];
      if (!att || !def) return send(res, 404, { error: 'Город не найден' });
      if (att.banned) return send(res, 403, { error: 'Ваш город забанен' });
      if (!ownerGuard(res, req, att)) return;
      if (!rateLimit(req, 'scout:' + ak, 30, 60000)) return send(res, 429, { error: 'Слишком часто — подождите минуту' });
      const myLvl = scoutLvlOf(att);
      if (myLvl <= 0) return send(res, 400, { error: 'Нужен лагерь разведчиков' });
      const defLvl = scoutLvlOf(def);
      if (myLvl < defLvl)
        return send(res, 403, { error: 'Разведка провалилась: у «' + def.city + '» лагерь разведчиков ур.' + defLvl +
          ', а у вас ур.' + myLvl + ' — нужен не ниже', failed: true });
      const now = Date.now();
      const intel = { armyPower: Math.max(0, Math.round(def.armyPower || 0)), wall: def.wall || 1,
        armyShare: armyShareOf(defArmyPOf(def, now)), heroLvl: def.heroLvl || 1, scoutLvl: defLvl, ts: now };
      att.scouted = att.scouted || {};
      att.scouted[dk] = intel;
      savePlayers();
      return send(res, 200, { ok: true, intel: intel });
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
      if (!ownerGuard(res, req, att)) return;   // действовать можно только со своего устройства
      const now = Date.now();
      if (att.alliance && def.alliance && att.alliance === def.alliance)
        return send(res, 403, { error: 'На союзников по альянсу нападать нельзя' });
      if ((def.shieldUntil || 0) > now)
        return send(res, 403, { error: 'На цель наложен щит — атака невозможна до ' + new Date(def.shieldUntil).toLocaleString('ru-RU') });
      // Отряды: одновременно в походе не больше, чем героев (1 + найденные).
      // Первый отряд выходит не чаще раза в минуту, следующие — пока есть свободный герой.
      const myRaids = pvpRaidsOf(att);
      const sqLimit = squadLimitOf(att);
      const sinceAtk = now - (rateAttack[ak] || 0);
      if (myRaids.length === 0 && sinceAtk < 60000) return send(res, 429, { error: 'Набеги не чаще 1 раза в минуту' });
      if (myRaids.length > 0 && sinceAtk < 3000) return send(res, 429, { error: 'Слишком часто — подождите пару секунд' });
      if (myRaids.length >= sqLimit)
        return send(res, 409, { error: 'Все отряды в походе (' + myRaids.length + ' из ' + sqLimit + ') — дождитесь возврата или освободите героя' });
      // марш: время похода зависит от расстояния (20 с за клетку, умение альянса ускоряет)
      const mi = marchInfo(att, def);
      const eta = mi.ms;
      // Сила армии берётся из серверной записи, а не из тела запроса:
      // раньше сюда можно было прислать power: 1e9.
      const power = Math.max(0, Math.round(att.armyPower || 0));
      if (power <= 0) return send(res, 400, { error: 'У города нет войска для набега' });
      // На один город одновременно идёт только один набег/штурм: иначе второй
      // марш затирал оповещение и ломал уже объявленный групповой штурм.
      if (def.incoming && !def.incoming.claimed && def.incoming.end > now)
        return send(res, 409, { error: 'На этот город уже идёт набег или штурм — дождитесь исхода' });
      rateAttack[ak] = now;
      const attP = (b.armyP && typeof b.armyP === 'object') ? normArmyP(b.armyP) : (att.armyP || null);
      if (b.coop){
        // групповой штурм: до 5 городов, союзники могут присоединиться до прибытия войска
        const rid = 'r' + now.toString(36) + Math.floor(Math.random()*1e5);
        raids[dk] = { id: rid, target: def.city, initiator: att.city, ikey: ak, end: now + eta,
          members: [{ city: att.city, key: ak, power: power, armyP: attP }] };
        def.incoming = { from: att.city, key: ak, end: now + eta, power: power, coop: true, raidId: rid, armyP: attP };
        myRaids.push({ target: dk, end: now + eta, hero: (typeof b.hero === 'string' ? b.hero.slice(0, 24) : null) });
        saveRaids(); savePlayers();
        pushChat('', '⚔ «' + att.city + '» объявляет групповой штурм на «' + def.city + '» (1/' + RAID_MAX + ', ' + mi.cells + ' кл., в пути ~' + mi.mins + ' мин). Присоединиться можно на Карте до прибытия войска', true);
        return send(res, 200, { ok: true, eta: eta, cells: mi.cells, target: def.city, raidId: rid });
      }
      def.incoming = { from: att.city, key: ak, end: now + eta, power: power, armyP: attP };
      myRaids.push({ target: dk, end: now + eta, hero: (typeof b.hero === 'string' ? b.hero.slice(0, 24) : null) });
      savePlayers();
      pushChat('', '⚔ «' + att.city + '» объявляет набег на «' + def.city + '» — войско в пути (' + mi.cells + ' кл., ~' + mi.mins + ' мин)', true);
      return send(res, 200, { ok: true, eta: eta, cells: mi.cells, target: def.city, squads: myRaids.length, squadLimit: sqLimit });
    }
    if (req.method === 'POST' && p === '/api/attack-arrive'){
      const b = await body(req);
      const ak = keyOf(b.city || ''), dk = keyOf(b.target || '');
      if (!ak || !dk) return send(res, 400, { error: 'Нужны имена атакующего и цели' });
      const att = players[ak], def = players[dk];
      if (!att || !def) return send(res, 404, { error: 'Один из городов не найден' });
      if (!ownerGuard(res, req, att)) return;
      const myRaid = pvpRaidsOf(att).filter(x => x && x.target === dk)[0];
      if (!myRaid)
        return send(res, 409, { error: 'Активного марша на этот город нет' });
      const inc = def.incoming;
      if (!inc || inc.key !== ak)
        return send(res, 409, { error: 'Оповещение о набеге не найдено' });
      const now = Date.now();
      if (now < inc.end)
        return send(res, 409, { error: 'Войско ещё в пути (' + Math.ceil((inc.end - now)/1000) + ' с)' });
      inc.claimed = true;
      inc.claimedAt = now;
      const wl = hasTownCells(def) ? wallLevelOf(def) : (def.wall || 0);
      // умение альянса «Защита армии»: +2% обороны за уровень
      const defRaw = Math.round(defPowerOf(def, now) * (1 + allyBonus(def.alliance, 'def')));
      const defP = defArmyPOf(def, now);
      // групповой штурм: собираем всех присоединившихся; у каждого отряда свой состав,
      // поэтому сила каждого умножается на свой контр-множитель против гарнизона
      let members = [att.city];
      let attP = normArmyP(inc.armyP || att.armyP);
      let total;
      if (inc.coop && raids[dk]){
        const r = raids[dk];
        attP = { inf: 0, mage: 0, cav: 0, treb: 0 };
        total = 0;
        for (const m of r.members){
          const mp = normArmyP(m.armyP || att.armyP);
          for (const k of UNIT_KEYS) attP[k] += mp[k];
          const mk = players[m.key];
          const sm = specVsMul(mk && mk.units, armyShareOf(defP), def.units);
          total += Math.round((m.power || 0) * counterMul(mp, defP) * sm * (1 + allyBonus(mk && mk.alliance, 'atk')));
        }
        members = r.members.map(m => m.city);
      } else {
        // умение альянса «Атака армии»: +2% силы за уровень
        const sm0 = specVsMul(att.units, armyShareOf(defP), def.units);
        total = Math.round((inc.power || 0) * counterMul(attP, defP) * sm0 * (1 + allyBonus(att.alliance, 'atk')));
      }
      const atkMul = counterMul(attP, defP) * specVsMul(att.units, armyShareOf(defP), def.units);
      const defMul = counterMul(defP, attP) * specVsMul(def.units, armyShareOf(attP), att.units) * specDefVs(att.units, armyShareOf(defP));
      const defEff = Math.round(defRaw * defMul);
      const bp = siegeBlueprint(defEff, wl);
      bp.apStart = total; bp.defRaw = defRaw; bp.atkMul = round2(atkMul); bp.defMul = round2(defMul);
      savePlayers();
      return send(res, 200, { ok: true,
        def: { power: defRaw, powerEff: defEff, wall: wl, name: def.city, atkMul: bp.atkMul, defMul: bp.defMul, share: armyShareOf(defP),
               reinf: (def.reinf || []).filter(r => (r.expire || 0) > now).map(r => ({ from: r.from, power: r.power, hero: r.hero })) },
        siege: bp, total: total, members: members });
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
      if (!ownerGuard(res, req, att)) return;
      const now = Date.now();
      const r = raids[dk];
      const isCoop = !!(r && r.ikey === ak);
      // Исход боя определяет сервер: сила атакующего из записи, оборона —
      // армия цели + подкрепления + стена. Клиентский win больше не принимается.
      // В групповом штурме бьёт сумма: инициатор + отряды союзников, которые
      // уже списаны с их армий при вступлении в штурм.
      // Обе стороны получают контр-множитель по составу войск (UNIT_VS).
      const defP = defArmyPOf(def, now);
      const ownP = normArmyP((b.armyP && typeof b.armyP === 'object') ? b.armyP : (inc.armyP || att.armyP));
      const ownRaw = Math.max(0, Math.round(att.armyPower || 0));
      const ownSpecMul = specVsMul(att.units, armyShareOf(defP), def.units);
      let ownAtk = Math.max(0, Math.round(ownRaw * counterMul(ownP, defP) * ownSpecMul * (1 + allyBonus(att.alliance, 'atk'))));
      let atkTotal = ownAtk;
      const allP = normArmyP(ownP);
      if (isCoop){
        const allies = r.members.filter(m => m.key !== ak);
        for (const m of allies){
          const mp = normArmyP(m.armyP || null);
          for (const k of UNIT_KEYS) allP[k] += mp[k];
          const mk2 = players[m.key];
          atkTotal += Math.max(0, Math.round(Math.max(0, Math.round(m.power || 0)) * counterMul(mp, defP) * specVsMul(mk2 && mk2.units, armyShareOf(defP), def.units) * (1 + allyBonus(mk2 && mk2.alliance, 'atk'))));
        }
      }
      const wl2 = hasTownCells(def) ? wallLevelOf(def) : (def.wall || 0);
      const defRaw2 = Math.round(defPowerOf(def, now) * (1 + allyBonus(def.alliance, 'def')));
      const defEff2 = Math.round(defRaw2 * counterMul(defP, allP) * specVsMul(def.units, armyShareOf(allP), att.units) * specDefVs(att.units, armyShareOf(defP)));
      const bp2 = siegeBlueprint(defEff2, wl2);
      let win, attLoss, defLoss, atkPowerRec = Math.round(atkTotal), defPowerRec = Math.round(defEff2 * (1 + 0.05 * wl2));
      let siegeUsed = false;
      const sgRep = (b.siege && typeof b.siege === 'object') ? b.siege : null;
      if (sgRep){
        // Отчёт пошаговой осады: проверяем, что он не противоречит сам себе и
        // серверным числам (гарнизон, войско). Победа — только если гарнизон разбит
        // в ноль, а войско и герой живы; поражение — гарнизон цел.
        const apStart = Math.max(1, atkTotal);
        const apLeft = clampInt(Math.round(Number(sgRep.apLeft) || 0), 0, Math.round(apStart * 1.05));
        const garLeft = clampInt(Math.round(Number(sgRep.garLeft) || 0), 0, bp2.garHp);
        const heroHp = clampInt(Math.round(Number(sgRep.heroHp) || 0), 0, 1e9);
        const turns = clampInt(Math.round(Number(sgRep.turns) || 0), 0, 500);
        const claimed = !!sgRep.win;
        const consistent = turns >= 1 && (claimed ? (garLeft <= 0 && apLeft > 0 && heroHp > 0) : (garLeft > 0));
        if (consistent){
          siegeUsed = true;
          win = claimed;
          attLoss = Math.min(0.95, Math.max(0, 1 - apLeft / apStart));          // по потерям силы войска в осаде
          defLoss = Math.min(0.95, Math.max(0, (1 - garLeft / bp2.garHp) * 0.8)); // по разбитому гарнизону
        }
      }
      if (!siegeUsed){
        // старый клиент или несогласованный отчёт — считаем как раньше, одной формулой
        const battle = resolveBattle(att, def, now, atkTotal, defEff2);
        win = battle.win; attLoss = battle.attLoss; defLoss = battle.defLoss;
      }
      let lootG = 0, lootF = 0;
      // потери в агрегатной модели: у сервера хранится сила армии, а не отряды.
      // Потери записываем в armyDebt — иначе следующий sync со старой силой
      // от клиента стёр бы их. Инициатор штурма теряет только соразмерно своей
      // доле (ownAtk), а не всей сумме союзников.
      // потери считаем от «сырой» силы атакующего (ownRaw), а не от эффективной:
      // armyPower хранится без контр-множителей
      const attAfter = Math.max(0, Math.round(ownRaw * (1 - attLoss)));
      const attLost = Math.max(0, ownRaw - attAfter);
      const defAfter = Math.max(0, Math.round((def.armyPower || 0) * (1 - defLoss)));
      const defLost = Math.max(0, Math.max(0, Math.round(def.armyPower || 0)) - defAfter);
      att.armyPower = attAfter;
      att.armyDebt = (att.armyDebt || 0) + attLost;
      def.armyPower = defAfter;
      def.armyDebt = (def.armyDebt || 0) + defLost;
      if (win){
        // грабим из настоящей городской казны жертвы (с учётом накопившейся добычи)
        const tdef = cityTick(def, now);
        lootG = Math.round((tdef.res.gold || 0) * 0.2);
        lootF = Math.round((tdef.res.food || 0) * 0.2);
        tdef.res.gold = Math.max(0, (tdef.res.gold || 0) - lootG);
        tdef.res.food = Math.max(0, (tdef.res.food || 0) - lootF);
        def.gold = Math.floor(tdef.res.gold);
        def.food = Math.floor(tdef.res.food);
      }
      // награбленное раскладываем по казнам победителей (один раз!)
      if (win && (lootG > 0 || lootF > 0)){
        if (isCoop){
          // лут делится между участниками пропорционально вкладу войск
          const total = r.members.reduce((s, m) => s + Math.max(0, Math.round(m.power || 0)), 0);
          r.members.forEach(m => {
            const p = players[m.key];
            if (!p) return;
            const share = total > 0 ? (m.power || 0) / total : 1/r.members.length;
            const g = Math.round(lootG * share), f = Math.round(lootF * share);
            if (p.town){
              cityTick(p, now);
              p.town.res.gold = Math.min(cityCap(p.town, 'gold'), (p.town.res.gold || 0) + g);
              p.town.res.food = Math.min(cityCap(p.town, 'food'), (p.town.res.food || 0) + f);
              p.gold = Math.floor(p.town.res.gold);
              p.food = Math.floor(p.town.res.food);
            }
            // lootIn — только для сообщения клиенту; ресурсы уже в казне
            p.lootIn = { gold: g, food: f, ts: now, from: def.city };
          });
        } else if (att.town){
          cityTick(att, now);
          att.town.res.gold = Math.min(cityCap(att.town, 'gold'), (att.town.res.gold || 0) + lootG);
          att.town.res.food = Math.min(cityCap(att.town, 'food'), (att.town.res.food || 0) + lootF);
          att.gold = Math.floor(att.town.res.gold);
          att.food = Math.floor(att.town.res.food);
        }
      }
      def.lastRaid = { from: isCoop ? att.city + ' и союзники (' + r.members.length + ')' : att.city,
        win: win, gold: lootG, food: lootF, ts: now };
      def.reinf = []; // подкрепления израсходованы в обороне
      delete def.incoming;
      att.pvpRaids = pvpRaidsOf(att).filter(x => x !== myRaid);
      if (isCoop) { delete raids[dk]; saveRaids(); }
      savePlayers();
      const rec = { id: attacks.length ? attacks[attacks.length-1].id + 1 : 1,
        from: att.city, to: def.city, win: win, lootG: lootG, lootF: lootF,
        atkPower: atkPowerRec, defPower: defPowerRec, ts: now };
      attacks.push(rec);
      while (attacks.length > 100) attacks.shift();
      saveAttacks();
      pushChat('', (win ? (isCoop
                        ? '⚔ Групповой штурм «' + att.city + '» и союзников (' + r.members.length + ') взял «' + def.city + '»: награблено ' + lootG + ' 💰 и ' + lootF + ' 🌾'
                        : '⚔ «' + att.city + '» разграбил «' + def.city + '»: награблено ' + lootG + ' 💰 и ' + lootF + ' 🌾')
                        : (isCoop
                        ? '🛡 «' + def.city + '» отбил групповой штурм ' + r.members.length + ' городов!'
                        : '🛡 «' + def.city + '» отбил штурм «' + att.city + '»!')), true);
      return send(res, 200, { ok: true, win: win, siegeUsed: siegeUsed, lootGold: lootG, lootFood: lootF, defPower: rec.defPower,
        armyPower: att.armyPower, atkPower: rec.atkPower });
    }

    // ---------- подкрепления и присоединение к штурму ----------
    if (req.method === 'POST' && p === '/api/reinforce'){
      const b = await body(req);
      const sk = keyOf(b.city || ''), dk = keyOf(b.target || '');
      if (!sk || !dk) return send(res, 400, { error: 'Нужны имена городов' });
      const s = players[sk], d = players[dk];
      if (!s || !d) return send(res, 404, { error: 'Один из городов не найден' });
      if (s.banned || d.banned) return send(res, 403, { error: 'Город забанен' });
      if (!ownerGuard(res, req, s)) return;
      if (sk === dk) return send(res, 400, { error: 'Себе подкрепление не нужно' });
      if (!s.alliance || !d.alliance || s.alliance !== d.alliance)
        return send(res, 403, { error: 'Подкрепления можно отправлять только союзникам по альянсу' });
      const now = Date.now();
      if (now - (rateReinf[sk] || 0) < 60000) return send(res, 429, { error: 'Подкрепления не чаще 1 раза в минуту' });
      // Силу отряда берём не из тела запроса: ограничиваем её реальной армией
      // и списываем с армии отправителя (клиент уже убрал эти отряды у себя).
      // герой усиливает гарнизон по формуле сервера, а не по присланному числу
      const heroBonus = b.hero ? Math.round(14 + 3 * (s.heroLvl || 1)) : 0;
      const have = Math.max(0, Math.round(s.armyPower || 0));
      const power = clampInt(b.power, 0, 1e9);
      if (power <= 0) return send(res, 400, { error: 'Нулевая сила отряда' });
      if (power > have) return send(res, 400, { error: 'Отряд больше вашей армии — обновите игру (sync) и попробуйте снова' });
      if (s.reinfOut && s.reinfOut.end > now) return send(res, 409, { error: 'Подкрепление уже в пути — дождитесь его прибытия' });
      rateReinf[sk] = now;
      const sendPower = Math.min(power, have);
      s.armyPower = have - sendPower;
      // страховка от sync «в полёте» со старой силой: долг вычтётся из неё
      s.armyDebt = (s.armyDebt || 0) + sendPower;
      const rmi = marchInfo(s, d);
      s.reinfOut = { to: d.city, end: now + rmi.ms, power: power + heroBonus, hero: !!b.hero,
        armyP: (b.armyP && typeof b.armyP === 'object') ? normArmyP(b.armyP) : (s.armyP || null) };
      settleWorld(now);
      savePlayers();
      pushChat('', '⚜ «' + s.city + '» отправляет подкрепление «' + d.city + '» (' + power + ' силы' + (b.hero ? ', с героем' : '') + ') — в пути (' + rmi.cells + ' кл., ~' + rmi.mins + ' мин)', true);
      return send(res, 200, { ok: true, eta: rmi.ms, cells: rmi.cells, target: d.city });
    }
    if (req.method === 'POST' && p === '/api/raid-join'){
      const b = await body(req);
      const k = keyOf(b.city || '');
      const pl = players[k];
      if (!pl || pl.banned) return send(res, 403, { error: 'Подключитесь к серверу' });
      if (!ownerGuard(res, req, pl)) return;
      const r = raids[keyOf(String(b.target || ''))];
      if (!r || Date.now() > r.end) return send(res, 409, { error: 'Активного штурма нет или войско уже прибыло' });
      if (r.members.length >= RAID_MAX) return send(res, 400, { error: 'Штурм уже полон (' + RAID_MAX + ')' });
      const dk2 = keyOf(r.target);
      const def = players[dk2];
      if (!def) return send(res, 404, { error: 'Цель не найдена' });
      if (k === dk2) return send(res, 400, { error: 'На себя нападать нельзя' });
      if (pl.alliance && def.alliance && pl.alliance === def.alliance)
        return send(res, 403, { error: 'На союзников по альянсу нападать нельзя' });
      if (r.members.some(m => m.key === k)) return send(res, 400, { error: 'Вы уже в этом штурме' });
      // отряд должен успеть дойти до прибытия инициатора: время пути — по расстоянию
      const jmi = marchInfo(pl, def);
      if (Date.now() + jmi.ms > r.end + 2000)
        return send(res, 409, { error: 'Не успеваете к штурму: идти ' + jmi.cells + ' кл. (~' + jmi.mins + ' мин), а до прибытия инициатора осталось ' + Math.max(1, Math.round((r.end - Date.now()) / 1000)) + ' с. Перенесите город ближе или начинайте свой штурм' });
      // Отряд берём из реальной армии и списываем его с отправителя
      const have = Math.max(0, Math.round(pl.armyPower || 0));
      const power = clampInt(b.power, 0, 1e9);
      if (power <= 0) return send(res, 400, { error: 'Нулевая сила отряда' });
      if (power > have) return send(res, 400, { error: 'Отряд больше вашей армии — обновите игру (sync) и попробуйте снова' });
      pl.armyPower = have - power;
      pl.armyDebt = (pl.armyDebt || 0) + power;   // страховка от sync «в полёте»
      r.members.push({ city: pl.city, key: k, power: power, armyP: (b.armyP && typeof b.armyP === 'object') ? normArmyP(b.armyP) : (pl.armyP || null) });
      settleWorld(Date.now());
      saveRaids(); savePlayers();
      pushChat('', '⚔ «' + pl.city + '» присоединился к штурму на «' + def.city + '» (' + r.members.length + '/' + RAID_MAX + ')', true);
      return send(res, 200, { ok: true, members: r.members.length, end: r.end });
    }

    // ---------- проверка имени города ----------
    if (req.method === 'POST' && p === '/api/check-name'){
      const b = await body(req);
      const name = validName(b.name);
      if (!name) return send(res, 400, { error: 'Имя города: 2–20 символов, только буквы, цифры, пробел и . , \' -' });
      const nk = keyOf(name);
      // своё текущее имя не считается «занятым» — можно оставить
      const taken = nk !== keyOf(b.city || '') && !!players[nk];
      return send(res, 200, { ok: true, name: name, taken: taken });
    }

    // ---------- перенос города по мировой карте ----------
    // Любой свободный участок 40×40; перенос раз в 10 минут, пока войско не в походе.
    if (req.method === 'POST' && p === '/api/city/relocate'){
      const b = await body(req);
      const k = keyOf(b.city || '');
      const pl = players[k];
      if (!pl || pl.banned) return send(res, 403, { error: 'Подключитесь к серверу' });
      if (!ownerGuard(res, req, pl)) return;
      const now = Date.now();
      const nx = Math.round(Number(b.x)), ny = Math.round(Number(b.y));
      if (!isFinite(nx) || !isFinite(ny) || nx < 0 || ny < 0 || nx >= WORLD_SIZE || ny >= WORLD_SIZE)
        return send(res, 400, { error: 'Координаты вне карты (0…' + (WORLD_SIZE - 1) + ')' });
      if (pvpRaidsOf(pl).length || (pl.pvpRaid && pl.pvpRaid.end > now)) return send(res, 403, { error: 'Войско в походе — перенос невозможен' });
      if (pl.reinfOut && pl.reinfOut.end > now) return send(res, 403, { error: 'Подкрепление в пути — перенос невозможен' });
      if (pl.incoming && !pl.incoming.claimed && pl.incoming.end > now)
        return send(res, 403, { error: 'На ваш город идёт набег — переезд под огнём невозможен' });
      const cdLeft = MOVE_CD - (now - (pl.moveAt || 0));
      if (cdLeft > 0) return send(res, 429, { error: 'Перенос доступен раз в ' + (MOVE_CD >= 60000 ? Math.round(MOVE_CD / 60000) + ' мин' : (MOVE_CD / 1000) + ' с') + ' — осталось ' + Math.ceil(cdLeft / 1000) + ' с', cooldown: cdLeft });
      if (nx === pl.x && ny === pl.y) return send(res, 400, { error: 'Город уже стоит на этой клетке' });
      const rsv = NPCS.find(n => n.x === nx && n.y === ny) || BOSSES.find(b => b.x === nx && b.y === ny);
      if (rsv) return send(res, 409, { error: 'Клетка (' + nx + ', ' + ny + ') занята: там ' + (rsv.name || 'крепость') + ' — выберите свободную' });
      const occ = Object.keys(players).find(q => q !== k && !players[q].banned && players[q].x === nx && players[q].y === ny);
      if (occ) return send(res, 409, { error: 'Клетка (' + nx + ', ' + ny + ') занята городом «' + players[occ].city + '»' });
      const oldX = pl.x, oldY = pl.y;
      pl.x = nx; pl.y = ny; pl.moveAt = now;
      savePlayers();
      const dc = (pl.alliance ? ' (альянс «' + pl.alliance + '»)' : '');
      pushChat('', '🏰 «' + pl.city + '» перенёс город с (' + oldX + ', ' + oldY + ') на (' + nx + ', ' + ny + ')' + dc, true);
      return send(res, 200, { ok: true, x: nx, y: ny, cooldown: MOVE_CD });
    }

    // ---------- альянсы ----------
    // ---------- альянсы: умения (вложения), заявки, приглашения, права лидера ----------
    const allyMemberCtx = (b) => {
      const k = keyOf(b.city || '');
      const pl = players[k];
      if (!pl || pl.banned) return { err: [403, 'Подключитесь к серверу'] };
      if (!pl.alliance) return { err: [400, 'Вы не в альянсе'] };
      const al = alliances[keyOf(pl.alliance)];
      if (!al){ pl.alliance = null; savePlayers(); return { err: [400, 'Альянс не найден — вы вне альянса, вступите заново'] }; }
      return { k, pl, al };
    };
    // вложение в умение: 1, 5 или 10 вложений за раз; уровень = 50+10·L вложений
    if (req.method === 'POST' && p === '/api/alliance/upgrade'){
      const b = await body(req);
      const cx = allyMemberCtx(b);
      if (cx.err) return send(res, cx.err[0], { error: cx.err[1] });
      const { k, pl, al } = cx;
      if (!ownerGuard(res, req, pl)) return;
      const perk = String(b.perk || '');
      if (!ALLY_PERKS[perk]) return send(res, 400, { error: 'Неизвестное умение' });
      const pay = (b.pay === 'gems' || b.pay === 'ducats') ? b.pay : 'res';
      const st = perkState(al, perk);
      const remaining = allyRemainingContribs(al, perk);
      if (remaining <= 0) return send(res, 400, { error: 'Умение уже максимального уровня (' + ALLY_PERK_MAX + ')' });
      let count = clampInt(b.count || 1, 1, 10);
      if (count > remaining) count = remaining;
      // цена считается по текущему уровню умения
      const unit = allyContributionCost(st.lvl, pay);
      let total;
      if (pay === 'gems' || pay === 'ducats') total = unit * count;
      else total = { wood: unit.wood * count, stone: unit.stone * count, food: unit.food * count, gold: unit.gold * count };
      const now = Date.now();
      if (pay === 'gems'){
        if ((pl.gems || 0) < total) return send(res, 400, { error: 'Нужно ' + total + ' 💎 — у вас ' + Math.floor(pl.gems || 0) });
      } else if (pay === 'ducats'){
        if ((pl.ducats || 0) < total) return send(res, 400, { error: 'Нужно ' + total + ' 🪙 — у вас ' + (pl.ducats || 0) });
      } else {
        const c = cityInit(pl);
        cityTick(pl, now);
        for (const r in total) if ((c.res[r] || 0) < total[r])
          return send(res, 400, { error: 'Не хватает ресурсов на ' + count + ' влож.: нужно ' + total.wood + ' 🪵, ' + total.stone + ' 🪨, ' + total.food + ' 🌾, ' + total.gold + ' 💰' });
      }
      if (pay === 'gems') pl.gems = (pl.gems || 0) - total;
      else if (pay === 'ducats') pl.ducats = (pl.ducats || 0) - total;
      else {
        const c = cityInit(pl); cityTick(pl, now);
        for (const r in total) c.res[r] -= total[r];
        pl.gold = Math.floor(c.res.gold); pl.food = Math.floor(c.res.food);
      }
      // вкладываем count раз с переносом прогресса на следующий уровень
      const ns = { lvl: st.lvl, prog: Math.min(st.prog, allyPerkNeed(st.lvl)) };
      let levelUps = 0, applied = 0;
      for (let i = 0; i < count; i++){
        if (ns.lvl >= ALLY_PERK_MAX) break;
        ns.prog += 1; applied++;
        if (ns.prog >= allyPerkNeed(ns.lvl)){ ns.prog = 0; ns.lvl += 1; levelUps++; }
      }
      al.perks = al.perks || {};
      al.perks[perk] = ns;
      al.contrib = al.contrib || {};
      al.contrib[k] = (al.contrib[k] || 0) + applied;
      saveAlliances(); savePlayers();
      const P = ALLY_PERKS[perk];
      if (levelUps > 0)
        pushChat('', '⚜ Альянс «' + al.name + '» изучил умение «' + P.name + '» до ур.' + ns.lvl + '/' + ALLY_PERK_MAX + ' — вложился город «' + pl.city + '»', true);
      return send(res, 200, { ok: true, perk: perk, count: applied, levelUps: levelUps,
        lvl: ns.lvl, prog: ns.prog, need: ns.lvl >= ALLY_PERK_MAX ? 0 : allyPerkNeed(ns.lvl),
        pay: pay, cost: total, perks: allyPerksOf(al.name), perkProg: allyProgressOf(al.name),
        gems: pl.gems || 0, ducats: pl.ducats || 0, contrib: al.contrib[k] || 0 });
    }
    if (req.method === 'POST' && p === '/api/alliance/create'){
      const b = await body(req);
      const k = keyOf(b.city || '');
      const pl = players[k];
      if (!pl || pl.banned) return send(res, 403, { error: 'Подключитесь к серверу' });
      if (!ownerGuard(res, req, pl)) return;
      if (pl.alliance && !alliances[keyOf(pl.alliance)]){ pl.alliance = null; }
      if (pl.alliance) return send(res, 400, { error: 'Вы уже в альянсе «' + pl.alliance + '» — сначала покиньте его' });
      const name = validName(b.name);
      if (!name) return send(res, 400, { error: 'Название альянса: 2-20 символов, без разметки' });
      const nk = keyOf(name);
      if (alliances[nk]) return send(res, 409, { error: 'Альянс с таким названием уже есть' });
      alliances[nk] = { name: name, leader: pl.city, members: [k], created: Date.now(), perks: {},
        requests: [], contrib: {}, open: false };
      pl.alliance = name;
      saveAlliances(); savePlayers();
      pushChat('', '⚜ «' + pl.city + '» основал альянс «' + name + '»! Вступить можно в вкладке Карта', true);
      return send(res, 200, { ok: true, alliance: name, leader: pl.city });
    }
    // вступление: открытый альянс принимает сразу, закрытый — через заявку лидеру
    if (req.method === 'POST' && p === '/api/alliance/join'){
      const b = await body(req);
      const k = keyOf(b.city || '');
      const pl = players[k];
      if (!pl || pl.banned) return send(res, 403, { error: 'Подключитесь к серверу' });
      if (!ownerGuard(res, req, pl)) return;
      if (pl.alliance && !alliances[keyOf(pl.alliance)]){ pl.alliance = null; }
      if (pl.alliance) return send(res, 400, { error: 'Вы уже в альянсе — сначала покиньте его' });
      const al = alliances[keyOf(String(b.name || ''))];
      if (!al) return send(res, 404, { error: 'Альянс не найден' });
      if (al.members.length >= 50) return send(res, 400, { error: 'В альянсе уже 50 городов — лимит' });
      al.requests = al.requests || [];
      if (al.open){
        al.members.push(k);
        pl.alliance = al.name;
        al.requests = al.requests.filter(r => r.key !== k);
        saveAlliances(); savePlayers();
        pushChat('', '⚜ «' + pl.city + '» вступил в альянс «' + al.name + '» (' + al.members.length + '/50)', true);
        return send(res, 200, { ok: true, alliance: al.name, members: al.members.length, joined: true });
      }
      if (al.members.indexOf(k) < 0 && !al.requests.some(r => r.key === k)){
        al.requests.push({ key: k, city: pl.city, ts: Date.now() });
        saveAlliances();
        pushChat('', '📜 «' + pl.city + '» просит принять его в альянс «' + al.name + '» — заявка ждёт лидера (' + al.leader + ')', true);
      }
      return send(res, 200, { ok: true, pending: true, alliance: al.name });
    }
    if (req.method === 'POST' && p === '/api/alliance/leave'){
      const b = await body(req);
      const k = keyOf(b.city || '');
      const pl = players[k];
      if (!pl || !pl.alliance) return send(res, 400, { error: 'Вы не в альянсе' });
      if (!ownerGuard(res, req, pl)) return;
      const al = alliances[keyOf(pl.alliance)];
      pl.alliance = null;
      if (al){
        al.members = al.members.filter(m => m !== k);
        if (al.contrib && al.contrib[k] !== undefined) delete al.contrib[k];
        if (!al.members.length) delete alliances[keyOf(al.name)];
        else if (al.leader === pl.city) al.leader = players[al.members[0]] ? players[al.members[0]].city : al.leader;
        pushChat('', '⚜ «' + pl.city + '» покинул альянс «' + al.name + '»', true);
      }
      saveAlliances(); savePlayers();
      return send(res, 200, { ok: true });
    }
    if (req.method === 'POST' && p === '/api/alliance/accept'){
      const b = await body(req);
      const cx = allyMemberCtx(b); if (cx.err) return send(res, cx.err[0], { error: cx.err[1] });
      const { pl, al } = cx;
      if (!ownerGuard(res, req, pl)) return;
      if (al.leader !== pl.city) return send(res, 403, { error: 'Принимать заявки может только лидер альянса' });
      const rk = keyOf(b.reqCity || '');
      al.requests = (al.requests || []).filter(r => r.key !== rk);
      const np = players[rk];
      if (!np){ saveAlliances(); return send(res, 404, { error: 'Город заявки не найден' }); }
      if (np.alliance){ saveAlliances(); return send(res, 400, { error: 'Этот город уже в альянсе «' + np.alliance + '»' }); }
      if (al.members.length >= 50) return send(res, 400, { error: 'В альянсе уже 50 городов — лимит' });
      al.members.push(rk); np.alliance = al.name;
      saveAlliances(); savePlayers();
      pushChat('', '⚜ «' + np.city + '» принят в альянс «' + al.name + '» (' + al.members.length + '/50)', true);
      return send(res, 200, { ok: true, city: np.city, members: al.members.length });
    }
    if (req.method === 'POST' && p === '/api/alliance/reject'){
      const b = await body(req);
      const cx = allyMemberCtx(b); if (cx.err) return send(res, cx.err[0], { error: cx.err[1] });
      const { pl, al } = cx;
      if (!ownerGuard(res, req, pl)) return;
      if (al.leader !== pl.city) return send(res, 403, { error: 'Отклонять заявки может только лидер альянса' });
      const rk = keyOf(b.reqCity || '');
      al.requests = (al.requests || []).filter(r => r.key !== rk);
      saveAlliances();
      const rp = players[rk];
      if (rp) pushChat('', '📜 Альянс «' + al.name + '» отклонил заявку «' + rp.city + '»', true);
      return send(res, 200, { ok: true });
    }
    if (req.method === 'POST' && p === '/api/alliance/kick'){
      const b = await body(req);
      const cx = allyMemberCtx(b); if (cx.err) return send(res, cx.err[0], { error: cx.err[1] });
      const { k, pl, al } = cx;
      if (!ownerGuard(res, req, pl)) return;
      if (al.leader !== pl.city) return send(res, 403, { error: 'Исключать участников может только лидер альянса' });
      const tk = keyOf(b.target || '');
      if (tk === k) return send(res, 400, { error: 'Себя исключить нельзя — используйте «Покинуть альянс»' });
      const tp = players[tk];
      if (!tp || al.members.indexOf(tk) < 0) return send(res, 404, { error: 'Такого участника нет в альянсе' });
      al.members = al.members.filter(m => m !== tk);
      if (al.contrib) delete al.contrib[tk];
      tp.alliance = null;
      saveAlliances(); savePlayers();
      pushChat('', '⚜ Лидер альянса «' + al.name + '» исключил город «' + tp.city + '»', true);
      return send(res, 200, { ok: true, city: tp.city });
    }
    if (req.method === 'POST' && p === '/api/alliance/invite'){
      const b = await body(req);
      const cx = allyMemberCtx(b); if (cx.err) return send(res, cx.err[0], { error: cx.err[1] });
      const { pl, al } = cx;
      if (!ownerGuard(res, req, pl)) return;
      const tk = keyOf(b.target || '');
      const tp = players[tk];
      if (!tp || tp.banned) return send(res, 404, { error: 'Город не найден' });
      if (tk === keyOf(pl.city)) return send(res, 400, { error: 'Это ваш город' });
      if (tp.alliance) return send(res, 400, { error: 'Город «' + tp.city + '» уже в альянсе «' + tp.alliance + '»' });
      tp.invites = tp.invites || {};
      tp.invites[keyOf(al.name)] = { name: al.name, from: pl.city, ts: Date.now() };
      savePlayers();
      pushChat('', '✉ «' + pl.city + '» приглашает «' + tp.city + '» в альянс «' + al.name + '»', true);
      return send(res, 200, { ok: true, city: tp.city });
    }
    if (req.method === 'POST' && p === '/api/alliance/accept-invite'){
      const b = await body(req);
      const k = keyOf(b.city || '');
      const pl = players[k];
      if (!pl || pl.banned) return send(res, 403, { error: 'Подключитесь к серверу' });
      if (!ownerGuard(res, req, pl)) return;
      if (pl.alliance) return send(res, 400, { error: 'Вы уже в альянсе «' + pl.alliance + '»' });
      const al = alliances[keyOf(String(b.name || ''))];
      if (!al) return send(res, 404, { error: 'Альянс не найден' });
      if (al.members.length >= 50) return send(res, 400, { error: 'В альянсе уже 50 городов — лимит' });
      al.members.push(k); al.requests = (al.requests || []).filter(r => r.key !== k);
      pl.alliance = al.name;
      pl.invites = {};
      saveAlliances(); savePlayers();
      pushChat('', '⚜ «' + pl.city + '» принял приглашение и вступил в альянс «' + al.name + '» (' + al.members.length + '/50)', true);
      return send(res, 200, { ok: true, alliance: al.name, members: al.members.length });
    }
    if (req.method === 'POST' && p === '/api/alliance/set-open'){
      const b = await body(req);
      const cx = allyMemberCtx(b); if (cx.err) return send(res, cx.err[0], { error: cx.err[1] });
      const { pl, al } = cx;
      if (!ownerGuard(res, req, pl)) return;
      if (al.leader !== pl.city) return send(res, 403, { error: 'Менять набор может только лидер альянса' });
      al.open = !!b.open;
      saveAlliances();
      pushChat('', '⚜ Альянс «' + al.name + '»: ' + (al.open ? 'набор открыт — вступить можно без заявки' : 'набор по заявке — решает лидер'), true);
      return send(res, 200, { ok: true, open: !!al.open });
    }
    if (req.method === 'GET' && p === '/api/alliance/info'){
      const al = alliances[keyOf(url.searchParams.get('name') || '')];
      if (!al){
        const vk0 = keyOf(url.searchParams.get('city') || '');
        const vp0 = vk0 ? players[vk0] : null;
        if (vp0 && vp0.alliance && !alliances[keyOf(vp0.alliance)]){ vp0.alliance = null; savePlayers(); }
        return send(res, 404, { error: 'Альянс не найден', gone: true });
      }
      const vk = keyOf(url.searchParams.get('city') || '');
      const viewer = vk ? players[vk] : null;
      const viewerOk = !!(viewer && ownerOk(req, viewer) && viewer.alliance === al.name);
      const isLeader = viewerOk && al.leader === viewer.city;
      const contrib = al.contrib || {};
      const members = al.members.map(mk => players[mk]).filter(Boolean)
        .map(x => ({ city: x.city, heroLvl: x.heroLvl, armyPower: x.armyPower || 0,
                    x: x.x, y: x.y, contrib: contrib[keyOf(x.city)] || 0,
                    shieldUntil: x.shieldUntil || 0, lastSeen: x.lastSeen || 0,
                    leader: x.city === al.leader }));
      members.sort((a, b) => (b.leader ? 1 : 0) - (a.leader ? 1 : 0) || (b.armyPower - a.armyPower));
      return send(res, 200, { name: al.name, leader: al.leader, total: al.members.length, created: al.created || 0,
        open: !!al.open, isLeader: isLeader,
        perks: allyPerksOf(al.name), perkProg: allyProgressOf(al.name),
        rules: { needBase: 50, needStep: 10, max: ALLY_PERK_MAX },
        requests: (viewerOk ? (al.requests || []).filter(r => players[r.key]).map(r => ({ city: r.city, heroLvl: players[r.key].heroLvl || 1, armyPower: players[r.key].armyPower || 0, ts: r.ts })) : []),
        power: members.reduce((s, m) => s + m.armyPower, 0), members: members.slice(0, 50) });
    }
    if (req.method === 'GET' && p === '/api/alliance/list'){
      const arr = Object.values(alliances).map(a => ({ name: a.name, leader: a.leader, open: !!a.open,
        members: a.members.length, power: a.members.reduce((s, mk) => s + (players[mk] ? (players[mk].armyPower || 0) : 0), 0) }))
        .sort((a, b) => b.power - a.power).slice(0, 30);
      return send(res, 200, { alliances: arr });
    }

    // ---------- БОССЫ: общий пул HP, удары, награды победителям ----------
    if (req.method === 'GET' && p === '/api/boss/list'){
      return send(res, 200, { bosses: BOSSES.map(bossInfo), hitCd: BOSS_HIT_CD });
    }
    if (req.method === 'POST' && p === '/api/boss/strike'){
      const b = await body(req);
      const k = keyOf(b.city || ''); const pl = players[k];
      if (!pl || pl.banned) return send(res, 403, { error: 'Подключитесь к серверу' });
      if (!ownerGuard(res, req, pl)) return;
      const boss = BOSSES.find(x => x.id === b.id);
      if (!boss) return send(res, 404, { error: 'Босс не найден' });
      const st = bossNorm(boss);
      const now = Date.now();
      if (st.hp <= 0){
        if ((st.respawnAt || 0) > now) return send(res, 400, { error: 'Босс повержен! Возродится через ' + Math.ceil((st.respawnAt - now) / 60000) + ' мин' });
        st.hp = boss.hp; st.contributors = {}; st.score = {}; st.respawnAt = 0;
      }
      const sinceHit = now - (pl.bossHitAt || 0);
      if (sinceHit < BOSS_HIT_CD) return send(res, 429, { error: 'Армия переводит дух — следующий удар через ' + Math.max(1, Math.ceil((BOSS_HIT_CD - sinceHit) / 1000)) + ' с' });
      const power = clampInt(pl.armyPower, 0, 1e9);
      if (power < 500) return send(res, 400, { error: 'Армия слишком слаба для удара по боссу (нужно от 500 силы)' });
      const raw = Math.round(power * (0.9 + Math.random() * 0.2));
      const dmg = Math.max(1, Math.min(raw, Math.round(boss.hp * 0.15), st.hp));
      st.hp = Math.max(0, st.hp - dmg);
      st.contributors[k] = (st.contributors[k] || 0) + dmg;
      // «кто больше вложил» считаем по вложенной силе, а не по срезанному урону:
      // иначе при упоре в срез 15% все удары равны и лучший определялся бы случайно
      st.score[k] = (st.score[k] || 0) + raw;
      pl.bossHitAt = now;
      pl.bossDmg = (pl.bossDmg || 0) + dmg;
      pl.armyPower = Math.max(0, Math.round(power * 0.94));   // босс огрызается: −6% силы армии
      let killed = false;
      let secretDrop = null;
      heroNorm(pl);
      if (st.hp <= 0){
        killed = true;
        const winners = Object.keys(st.contributors);
        for (const ck of winners){
          const cp = players[ck]; if (!cp) continue;
          eliteNorm(cp);
          const el = ELITE[boss.art];
          if (el && cp.elite.indexOf(el.id) < 0){ cp.elite.push(el.id); cp.eliteLvl[el.id] = 1; }
          cp.gems = (cp.gems || 0) + (boss.gems || 0);
          cp.gold = (cp.gold || 0) + (boss.gold || 0);
          cp.bossKills = (cp.bossKills || 0) + 1;
        }
        // секретный герой: тот, кто нанёс боссу больше всех урона, получает +1; на 5-й раз — «Драконорождённый»
        let topK = null, topD = 0;
        for (const ck of winners){ const sc = (st.score && st.score[ck]) || 0; if (sc > topD){ topD = sc; topK = ck; } }
        const topP = topK ? players[topK] : null;
        if (topP){
          heroNorm(topP);
          topP.bossTop = (topP.bossTop || 0) + 1;
          if (topP.bossTop >= 5 && topP.heroes.indexOf('dragonborn') < 0){
            topP.heroes.push('dragonborn'); secretDrop = 'dragonborn';
            pushChat('', '🐲 «' + topP.city + '» пять раз нанёс боссам больше всех урона — награда: секретный герой Драконорождённый!', true);
          }
        }
        const artName = (ELITE[boss.art] || {}).name || '';
        pushChat('', '🏆 ' + boss.icon + ' ' + boss.name + ' повержен! Победителей: ' + winners.length + ' — каждому «' + artName + '», ' + boss.gems + ' 💎 и ' + boss.gold + ' 💰', true);
        if (topP) pushChat('', '🎯 Больше всех вложил в победу над ' + boss.name + ': «' + topP.city + '» (вклад ' + topD + ') — счётчик добиваний: ' + (topP.bossTop || 0) + '/5', false);
        st.respawnAt = now + boss.respawnMs;
        st.contributors = {};
        st.score = {};
      }
      saveBossState();
      savePlayers();
      const elR = ELITE[boss.art] || {};
      return send(res, 200, { ok: true, dmg: dmg, hp: Math.max(0, st.hp), maxHp: boss.hp, killed: killed,
        armyPower: pl.armyPower, myDmg: pl.bossDmg || 0, cooldown: BOSS_HIT_CD, boss: bossInfo(boss),
        reward: killed ? { art: boss.art, name: elR.name || '', icon: elR.icon || '', gems: boss.gems, gold: boss.gold } : null,
        heroDrop: secretDrop, heroes: pl.heroes, bossTop: pl.bossTop || 0 });
    }

    // ---------- NPC-крепости: штурм, награда, торговец, наёмники ----------
    // ---------- обновление приложения: версия и раздача файла (APK/EXE) ----------
    if (req.method === 'GET' && p === '/api/app/version'){
      const up = loadAppUpdate();
      const base = (req.headers['x-forwarded-proto'] || 'http') + '://' + (req.headers.host || 'localhost');
      const out = { version: up.version || '1.0.0', android: null, windows: null };
      for (const plat of ['android', 'windows']){
        const inf = up[plat];
        if (inf && inf.file){
          const fp = path.join(DATA_DIR, 'updates', inf.file);
          out[plat] = { version: inf.version || up.version, file: inf.file, size: inf.size || 0,
            exists: fs.existsSync(fp), url: base + '/api/app/download/' + plat };
        }
      }
      return send(res, 200, out);
    }
    if (req.method === 'GET' && p.indexOf('/api/app/download/') === 0){
      const plat = p.slice('/api/app/download/'.length).replace(/[^a-z]/g, '');
      const up = loadAppUpdate();
      const inf = up[plat];
      if (!inf || !inf.file) return send(res, 404, { error: 'Нет файла обновления для ' + plat });
      const fp = path.join(DATA_DIR, 'updates', inf.file);
      if (!fs.existsSync(fp)) return send(res, 404, { error: 'Файл обновления не загружен на сервер' });
      const st = fs.statSync(fp);
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': st.size,
        'Content-Disposition': 'attachment; filename="' + inf.file.replace(/[^\w.\-]/g, '_') + '"' });
      fs.createReadStream(fp).pipe(res);
      return;
    }

    if (req.method === 'GET' && p === '/api/npc/list'){
      return send(res, 200, { npcs: NPCS.map(npcInfo), spec: SPEC_UNITS, merc: MERC_UNITS });
    }
    if (req.method === 'POST' && p === '/api/npc/siege'){
      const b = await body(req);
      const k = keyOf(b.city || ''); const pl = players[k];
      if (!pl || pl.banned) return send(res, 403, { error: 'Подключитесь к серверу' });
      if (!ownerGuard(res, req, pl)) return;
      const n = NPCS.find(x => x.id === b.id);
      if (!n) return send(res, 404, { error: 'Крепость не найдена' });
      const inf = npcInfo(n);
      if (!inf.ready) return send(res, 400, { error: 'Крепость разорена — защитники вернутся через ' + Math.ceil(inf.nextAt / 60000) + ' мин' });
      const share = n.share || { inf: 50, mage: 20, cav: 30, treb: 0 };
      // сессия осады: /api/npc/win примет победу только по ней и только один раз
      pl.npcSiege = { id: n.id, at: Date.now() };
      const attP = normArmyP(pl.armyP);
      npcUnitsNorm(pl);
      // контр-множители (UNIT_VS для стандартных войск + SPEC_VS для особых отрядов)
      const atkMul = counterMul(attP, share);
      const specMul = specVsMul(pl.units, share, null);
      const specDefMul = specDefVs(pl.units, share);
      // Крепость растёт вместе с армией игрока (×1 … ×2.6): эндгейм остаётся вызовом
      const sc = npcScale(pl);
      const defEff = Math.round(n.def * sc), wallsEff = Math.round(n.walls * sc);
      const wallLvl = 4 + Math.round(wallsEff / 700);
      const tTier = Math.max(1, Math.min(3, n.tier || 1));
      const myPower = Math.max(0, pl.armyPower || 0);
      const garHp = Math.round(defEff * 0.9 + myPower * (NPC_GAR_HP_K[tTier] || 1.8));
      const garAtk = Math.round(16 + defEff / 130 + myPower * (NPC_GAR_ATK_K[tTier] || 0.0008));
      return send(res, 200, { ok: true, npc: Object.assign({}, inf, { def: defEff, walls: wallsEff }),
        siege: { wallMax: wallsEff, wall: wallLvl, garHp: garHp, garAtk: garAtk, apStart: 0 },
        def: defEff, scale: Math.round(sc * 100), loot: { gold: Math.round(defEff * 6), food: Math.round(defEff * 4) },
        share: share, atkMul: round2(atkMul), specMul: round2(specMul), defMul: round2(counterMul(share, attP)), specDefMul: round2(specDefMul),
        mySpec: pl.units });
    }
    if (req.method === 'POST' && p === '/api/npc/win'){
      const b = await body(req);
      const k = keyOf(b.city || ''); const pl = players[k];
      if (!pl || pl.banned) return send(res, 403, { error: 'Подключитесь к серверу' });
      if (!ownerGuard(res, req, pl)) return;
      const n = NPCS.find(x => x.id === b.id);
      if (!n) return send(res, 404, { error: 'Крепость не найдена' });
      const inf = npcInfo(n);
      if (!inf.ready) return send(res, 400, { error: 'Крепость уже разорена — защитники ещё не вернулись' });
      // Победу принимаем только по открытой осаде этой же крепости (её создаёт /api/npc/siege)
      // и только один раз — иначе скрипт «побеждал» бы все крепости напрямую.
      const sg = pl.npcSiege;
      if (!sg || sg.id !== n.id || Date.now() - (sg.at || 0) > 30*60000)
        return send(res, 409, { error: 'Осада не начата или устарела — начните штурм заново', code: 'no_siege' });
      delete pl.npcSiege;
      NPC_STATE[n.id] = { clearedAt: Date.now(), by: pl.city };
      saveNpcState();
      npcUnitsNorm(pl);
      bpNorm(pl);
      pl.units[n.unit] = (pl.units[n.unit] || 0) + n.count;
      pl.npcWins = (pl.npcWins || 0) + 1;
      // обрывок чертежа: шанс 1–5% в зависимости от силы крепости, только по несобранным
      let bpDrop = null;
      const pool = Object.keys(SPEC_UNITS).filter(u => (pl.bp[u] || 0) < BP_PARTS);
      const bpChance = bpDropChance(n.def);
      if (pool.length && (process.env.GA_TEST ? true : Math.random() < bpChance)){
        const u = process.env.GA_TEST ? pool[0] : pool[Math.floor(Math.random() * pool.length)];
        pl.bp[u] = Math.min(BP_PARTS, (pl.bp[u] || 0) + 1);
        bpDrop = { unit: u, name: (SPEC_UNITS[u] || {}).name || u, part: pl.bp[u], parts: BP_PARTS, done: pl.bp[u] >= BP_PARTS, chance: Math.round(bpChance * 100) };
      }
      // герой-пленник: в темнице крепости томится следопыт или некромант (шанс 5% на каждого)
      heroNorm(pl);
      let heroDrop = null;
      const captPool = HERO_CAPTIVES.filter(h => pl.heroes.indexOf(h) < 0);
      if (captPool.length && (process.env.GA_TEST ? true : Math.random() < HERO_DROP_CHANCE)){
        heroDrop = process.env.GA_TEST ? captPool[0] : captPool[Math.floor(Math.random() * captPool.length)];
        pl.heroes.push(heroDrop);
        pushChat('', '🗝 «' + pl.city + '» освободил из плена героя (' + heroDrop + ') в крепости ' + n.name, true);
      }
      // 1%: в разорённой крепости прятался странствующий торговец
      let merchantRoll = false;
      if (!pl.merchant && !pl.merchantPending && (process.env.GA_TEST ? true : Math.random() < 0.01)){ merchantRoll = true; pl.merchantPending = 1; }
      savePlayers();
      pushChat('', '🏴 «' + pl.city + '» разорил ' + n.name + ' — добыча: ' + ((SPEC_UNITS[n.unit] || {}).name || n.unit) + ' ×' + n.count, true);
      // элитный артефакт: уникальная добыча крепости (один раз, шанс 4–6%)
      eliteNorm(pl);
      let eliteDrop = null;
      const el = eliteOfNpc(n.id);
      if (el){
        const have = pl.elite.indexOf(el.id) >= 0;
        if (!have){
          // первый дроп: шанс крепости (4–6%)
          if (process.env.GA_TEST ? true : Math.random() < el.chance){
            pl.elite.push(el.id); pl.eliteLvl[el.id] = 1;
            eliteDrop = { id: el.id, name: el.name, icon: el.icon, slot: el.slot, chance: el.chance, kind: 'new', lvl: 1, maxLvl: ELITE_MAX_LVL };
            pushChat('', '⚜ «' + pl.city + '» добыл элитный артефакт: ' + el.icon + ' ' + el.name, true);
          }
        } else {
          // уже есть: повторная победа усиливает артефакт (шанс 10%, +1 уровень, максимум +4)
          const cur = clampInt(pl.eliteLvl[el.id], 1, ELITE_MAX_LVL);
          if (cur < ELITE_MAX_LVL && (process.env.GA_TEST ? true : Math.random() < ELITE_UPGRADE_CHANCE)){
            pl.eliteLvl[el.id] = cur + 1;
            eliteDrop = { id: el.id, name: el.name, icon: el.icon, slot: el.slot, kind: 'upgrade', lvl: cur + 1, maxLvl: ELITE_MAX_LVL, chance: ELITE_UPGRADE_CHANCE };
            pushChat('', '⚜ «' + pl.city + '» усилил элитный артефакт: ' + el.icon + ' ' + el.name + ' → +' + cur + ' уровня', true);
          }
        }
      }
      savePlayers();
      return send(res, 200, { ok: true, unit: n.unit, count: n.count, units: pl.units, npcWins: pl.npcWins, merchantRoll: merchantRoll,
        bp: bpDrop, bpAll: pl.bp, bpChance: Math.round(bpChance * 100), elite: eliteDrop, eliteAll: pl.elite, eliteLvl: pl.eliteLvl,
        heroDrop: heroDrop, heroes: pl.heroes });
    }
    if (req.method === 'POST' && p === '/api/merchant/accept'){
      const b = await body(req);
      const k = keyOf(b.city || ''); const pl = players[k];
      if (!pl || pl.banned) return send(res, 403, { error: 'Подключитесь к серверу' });
      if (!ownerGuard(res, req, pl)) return;
      if (!pl.merchantPending && !pl.merchant) return send(res, 400, { error: 'Торговца нет' });
      pl.merchant = 1; pl.merchantPending = 0; savePlayers();
      pushChat('', '🧳 Странствующий торговец поселился в городе «' + pl.city + '» — открыта наёмная лавка', true);
      return send(res, 200, { ok: true, merchant: true });
    }
    if (req.method === 'POST' && p === '/api/merchant/decline'){
      const b = await body(req);
      const k = keyOf(b.city || ''); const pl = players[k];
      if (!pl) return send(res, 404, { error: 'Город не найден' });
      if (!ownerGuard(res, req, pl)) return;
      pl.merchantPending = 0; savePlayers();
      return send(res, 200, { ok: true });
    }
    if (req.method === 'POST' && p === '/api/merchant/blueprint/hire'){
      const b = await body(req);
      const k = keyOf(b.city || ''); const pl = players[k];
      if (!pl || pl.banned) return send(res, 403, { error: 'Подключитесь к серверу' });
      if (!ownerGuard(res, req, pl)) return;
      if (!pl.merchant) return send(res, 400, { error: 'Сначала найдите странствующего торговца' });
      bpNorm(pl);
      const uid = String(b.unit || '');
      if (!SPEC_UNITS[uid]) return send(res, 400, { error: 'Неизвестный чертёж' });
      if ((pl.bp[uid] || 0) < BP_PARTS) return send(res, 400, { error: 'Чертёж «' + SPEC_UNITS[uid].name + '» ещё не собран (' + (pl.bp[uid] || 0) + ' из ' + BP_PARTS + ' частей)' });
      const today = new Date().toISOString().slice(0, 10);
      if (pl.bpHires.day !== today) pl.bpHires = { day: today, used: 0 };
      if (pl.bpHires.used >= BP_HIRES_PER_DAY) return send(res, 400, { error: 'Лимит найма по чертежам на сегодня исчерпан (' + pl.bpHires.used + ' из ' + BP_HIRES_PER_DAY + ')' });
      pl.bpHires.used += 1;
      npcUnitsNorm(pl);
      pl.units[uid] = (pl.units[uid] || 0) + BP_HIRE_COUNT;
      savePlayers();
      pushChat('', '📜 «' + pl.city + '» нанял по чертежу ' + SPEC_UNITS[uid].name + ' ×' + BP_HIRE_COUNT + ' (бесплатно)', true);
      return send(res, 200, { ok: true, unit: uid, added: BP_HIRE_COUNT, count: pl.units[uid], units: pl.units, bpHires: pl.bpHires, perDay: BP_HIRES_PER_DAY });
    }
    if (req.method === 'POST' && p === '/api/merchant/hire'){
      const b = await body(req);
      const k = keyOf(b.city || ''); const pl = players[k];
      if (!pl || pl.banned) return send(res, 403, { error: 'Подключитесь к серверу' });
      if (!ownerGuard(res, req, pl)) return;
      if (!pl.merchant) return send(res, 400, { error: 'Сначала найдите странствующего торговца' });
      const uid = String(b.unit || '');
      const u = MERC_UNITS[uid];
      if (!u) return send(res, 400, { error: 'Неизвестный наёмник' });
      const cnt = clampInt(b.count || 1, 1, 20);
      const t = cityTick(pl, Date.now());
      const price = u.gold * cnt;
      if ((t.res.gold || 0) + 1e-6 < price) return send(res, 400, { error: 'Не хватает золота: нужно ' + price + ', в казне ' + Math.floor(t.res.gold || 0) });
      t.res.gold = Math.max(0, (t.res.gold || 0) - price);
      pl.gold = Math.floor(t.res.gold);
      npcUnitsNorm(pl);
      pl.units[uid] = (pl.units[uid] || 0) + cnt;
      savePlayers();
      return send(res, 200, { ok: true, unit: uid, count: pl.units[uid], gold: pl.gold, price: price, units: pl.units });
    }

    // ---------- админ ----------
    if (req.method === 'POST' && p === '/api/admin/login'){
      if (!rateLimit(req, 'adminlogin', 10, 60000)) return send(res, 429, { error: 'Слишком много попыток входа — подождите минуту' });
      const b = await body(req);
      if (!ADMIN_PASS) return send(res, 503, { error: 'На сервере не задан GA_ADMIN_PASS' });
      const a = Buffer.from(String(b.password || ''));
      const c = Buffer.from(String(ADMIN_PASS));
      const same = a.length === c.length && crypto.timingSafeEqual(a, c);
      if (!same) {
        console.warn('⚠ неудачный вход в админку с ' + (req.socket.remoteAddress || '?'));
        return send(res, 401, { error: 'Неверный админ-пароль' });
      }
      adminToken = crypto.randomBytes(24).toString('hex');
      adminTokenAt = Date.now();
      return send(res, 200, { ok: true, adminToken: adminToken, ttl: ADMIN_TOKEN_TTL });
    }
    // проверка админ-токена на остальных админ-роутах
    if (p.indexOf('/api/admin/') === 0 && p !== '/api/admin/login'){
      const got = String(req.headers['x-admin-token'] || '');
      const exp = Date.now() - adminTokenAt > ADMIN_TOKEN_TTL;
      const okTok = adminToken && got.length === adminToken.length &&
        crypto.timingSafeEqual(Buffer.from(got), Buffer.from(adminToken));
      if (!adminToken || exp || !okTok) {
        adminToken = exp ? null : adminToken;
        return send(res, 401, { error: 'Нет прав администратора (токен истёк — войдите заново)' });
      }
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
      if (!players[k].adminKeep || typeof players[k].adminKeep !== 'object') players[k].adminKeep = {};
      ['heroLvl','dungeon','wave','rep','endlessBest','ducats','armyPower','wall','gold','food','gems'].forEach(f => {
        if (patch[f] === undefined) return;
        const v = patch[f];
        // строка с +/− — прибавить/убавить; число — установить
        if (typeof v === 'string' && (v[0] === '+' || v[0] === '-'))
          players[k][f] = Math.max(0, (players[k][f] || 0) + parseInt(v, 10) || 0);
        else
          players[k][f] = clampInt(v, 0, 1e9);
        // «пол» админской выдачи: клиентский sync с меньшим значением не должен её стирать,
        // пока клиент не получил новое значение в saved (потом пол снимается)
        players[k].adminKeep[f] = players[k][f];
        // золото/еда живут в казне города — пополняем и её
        if (f === 'gold' || f === 'food'){
          const tA = cityInit(players[k]);
          tA.res[f] = Math.min(cityCap(tA, f, players[k]), Math.max(tA.res[f] || 0, players[k][f]));
          players[k][f] = Math.floor(tA.res[f] || 0);
          players[k].adminKeep[f] = players[k][f];
        }
        if (f === 'ducats') players[k].adminKeep[f] = players[k][f] + 0;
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
      delete pl.incoming; delete pl.pvpRaid; pl.pvpRaids = [];
      // пароль города сбрасывается: игрок зарегистрируется заново и начнёт с нуля
      delete pl.pass; delete pl.salt; delete pl.token;
      savePlayers();
      pushChat('', '☄ Администратор обнулил прогресс города «' + pl.city + '»', true);
      return send(res, 200, { ok: true });
    }
    if (req.method === 'POST' && p === '/api/admin/unbind'){
      // Игрок сменил устройство/почистил браузер: снимаем привязку, город
      // достанется тому, кто подключится следующим.
      const b = await body(req);
      const k = keyOf(String(b.city || ''));
      if (!players[k]) return send(res, 404, { error: 'Город не найден' });
      delete players[k].secret;
      delete players[k].ownerWarned;
      savePlayers();
      pushChat('', '🔑 «' + players[k].city + '» отвязан от устройства', true);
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
    console.error('✖ ' + p + ': ' + (e && e.stack || e));
    return send(res, 500, { error: 'Внутренняя ошибка сервера' });
  }
});

function shutdown(sig){
  console.log('… ' + sig + ': сохраняю данные');
  try { savePlayers(); saveChat(); saveAlliances(); saveRaids(); saveAttacks(); saveDonate(); } catch(e){}
  process.exit(0);
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

server.listen(PORT, () => {
  console.log('Летопись Королевства: сервер v3 слушает http://localhost:' + PORT);
  console.log('Данные: ' + DATA_DIR);
  if (!ADMIN_PASS) console.log('⚠ Админ-API отключено: перезапустите с GA_ADMIN_PASS=<пароль>');
});
