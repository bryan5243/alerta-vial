// Notificaciones push (Web Push). Las claves VAPID se crean una vez y se guardan en la base (db.push).
// Cada teléfono que activa los avisos queda en db.push.subs. No hay servicios de pago: lo envía el navegador del teléfono.
import webpush from 'web-push';
import crypto from 'node:crypto';
import { load, save } from './db.js';

function store() {
  const db = load();
  if (!db.push) db.push = {};
  if (!db.push.vapid) { const k = webpush.generateVAPIDKeys(); db.push.vapid = { publicKey: k.publicKey, privateKey: k.privateKey }; save(); }
  db.push.subs ||= []; db.push.last ||= {};
  return db.push;
}
export const publicKey = () => store().vapid.publicKey;
export const subCount = () => store().subs.length;

// admin = teléfono del administrador: además de las alertas recibe el aviso de cada reporte ciudadano nuevo
export function addSub(sub, admin = false) {
  if (!sub || typeof sub.endpoint !== 'string' || !/^https:\/\//.test(sub.endpoint) || !sub.keys?.p256dh || !sub.keys?.auth) return false;
  const p = store();
  admin = admin || p.subs.some(s => s.endpoint === sub.endpoint && s.admin);
  p.subs = p.subs.filter(s => s.endpoint !== sub.endpoint);
  if (p.subs.length >= 5000) p.subs.shift();
  p.subs.push({ endpoint: sub.endpoint, keys: { p256dh: String(sub.keys.p256dh), auth: String(sub.keys.auth) }, at: new Date().toISOString(), ...(admin ? { admin: true } : {}) });
  save(); return true;
}
export function removeSub(endpoint) { const p = store(); const n = p.subs.length; p.subs = p.subs.filter(s => s.endpoint !== endpoint); if (p.subs.length !== n) save(); }

export const adminCount = () => store().subs.filter(s => s.admin).length;
export async function sendAll({ title, body, tag, level, url, ask }, { adminOnly = false } = {}) {
  const p = store(), subs = adminOnly ? p.subs.filter(s => s.admin) : p.subs;
  webpush.setVapidDetails(process.env.VAPID_SUBJECT || 'mailto:alertavial@emovtt.gob.ec', p.vapid.publicKey, p.vapid.privateKey);
  const payload = JSON.stringify({ title, body, tag: tag || 'alertavial', level: level || 'normal', url: url || '/', ...(ask ? { ask } : {}) });
  let sent = 0, dead = [];
  await Promise.all(subs.map(s => webpush.sendNotification(s, payload, { TTL: 3 * 3600, urgency: 'high' }).then(() => { sent++; })
    .catch(e => { if (e.statusCode === 404 || e.statusCode === 410) dead.push(s.endpoint); })));
  if (dead.length) { p.subs = p.subs.filter(s => !dead.includes(s.endpoint)); save(); }
  return { sent, removed: dead.length, total: subs.length };
}

// Pregunta al administrador "¿llueve en el centro?": la respuesta llega desde los botones del aviso con este
// código firmado (vale 3 h), sin pedir la clave del panel en el teléfono.
const askSig = exp => crypto.createHmac('sha256', 'lluvia-centro|' + store().vapid.privateKey).update(String(exp)).digest('hex').slice(0, 32);
export const askToken = () => { const exp = Date.now() + 3 * 3600000; return `${exp}.${askSig(exp)}`; };
export function askTokenOk(t) {
  const [exp, sig] = String(t || '').split('.');
  if (!/^\d{13}$/.test(exp || '') || +exp < Date.now() || typeof sig !== 'string' || sig.length !== 32) return false;
  return crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(askSig(exp)));
}

const LV = { normal: 0, amarilla: 1, naranja: 2, roja: 3 };
const INT_TXT = ['Lluvia', 'Lluvia leve', 'Lluvia intensa', 'Lluvia muy fuerte'];
const NAME = { amarilla: 'Alerta amarilla', naranja: 'Alerta naranja', roja: 'Alerta roja' };
const COOLDOWN = 2 * 3600 * 1000;
// Decide qué avisar según el estado actual. Solo avisa cuando algo EMPIEZA o EMPEORA (no repite cada 5 minutos).
export async function checkAndNotify(st, { levelMessage, simulated } = {}) {
  const p = store(), now = Date.now(), out0 = [];
  // Las simulaciones llevan su propio registro y no tienen espera entre avisos: así cada prueba avisa,
  // y una prueba no bloquea el aviso de una lluvia real durante 2 h (antes compartían el mismo registro).
  if (!simulated && p.lastSim) {
    // Terminó una simulación con lluvia: se avisa que la prueba acabó (para probar el aviso de "paró la lluvia")
    if (p.lastSim.rain) { const m = { title: 'Prueba: Paró la lluvia', body: 'Terminó la simulación. Vuelve el clima real.', tag: 'lluvia', level: 'normal' }; out0.push({ k: 'stop', ...m }); if (p.subs.length) await sendAll(m); }
    delete p.lastSim; save();
  }
  const L = simulated ? (p.lastSim ||= { init: true }) : p.last;
  const pre = simulated ? 'Prueba: ' : '';
  const out = out0;
  const w = st.weather || {}, ol = w.outlook?.level;
  const storm = !!w.storm || !!w.thunder?.now || (w.intensity >= 4) || (w.outlook?.reasons || []).some(r => /prevé tormenta|reporta tormenta/.test(r));
  const rainy = ol === 'lloviendo' || w.intensity > 0;
  const soon = ol === 'probable';
  const can = k => simulated || !L[k + 'At'] || now - L[k + 'At'] > COOLDOWN;
  const fire = async (k, msg) => { L[k + 'At'] = now; save(); out.push({ k, ...msg }); if (p.subs.length) await sendAll(msg); };
  // 1) Nivel de alerta que sube
  const first = L.init !== true; L.init = true;
  const lv = LV[st.effective] ?? 0, prev = L.level ?? 0;
  if (!first && lv > prev && lv >= 1) await fire('level', { title: w.uplandHeavy && !w.intensity ? `${pre}Precaución: lluvia fuerte en la parte alta` : `${pre}${NAME[st.effective]} en Santa Rosa`, body: w.uplandHeavy && !w.intensity ? 'Puede crecer el río y las calles bajas pueden quedar intransitables. Evita las orillas y revisa el mapa antes de salir.' : st.effective === 'amarilla' && w.intensity > 0 ? `Está lloviendo${w.upland ? ' en la parte alta de Santa Rosa' : ' en la ciudad'}. Reduce la velocidad, evita zonas bajas y revisa el mapa antes de salir.` : levelMessage || 'Revisa el mapa para ver las calles afectadas.', tag: 'nivel', level: st.effective });
  L.level = lv;
  // 2) Tormenta
  if (!first && storm && !L.storm && can('storm')) await fire('storm', { title: `${pre}Tormenta en la zona`, body: 'Hay tormenta o se prevé en las próximas horas. Evita ríos, canales y calles bajas.', tag: 'tormenta', level: 'naranja' });
  L.storm = !!storm;
  // 3) Se aproxima lluvia / empezó a llover
  if (!first && !storm && soon && !L.soon && !rainy && !w.stationRain?.length && can('soon')) await fire('soon', { title: `${pre}Se aproxima lluvia`, body: w.outlook?.text || 'Es probable un aguacero en las próximas horas. Lleva paraguas.', tag: 'lluvia', level: 'amarilla' });
  L.soon = !!soon;
  // 3b) Precaución: llueve en las estaciones de los alrededores (El Guayabo, Ducupalta) aunque en la ciudad todavía no
  const nearSt = (w.sources || []).filter(s => s?.ok && s.wet && s.zone && s.zone !== 'baja').map(s => (/Estación (.+?) \(/.exec(s.name || '') || [])[1] || s.name);
  if (!first && nearSt.length && !rainy && !L.near && can('near')) await fire('near', { title: `${pre}Precaución: llueve cerca de Santa Rosa`, body: `${nearSt.length > 1 ? 'Las estaciones' : 'La estación'} ${nearSt.join(' y ')} ${nearSt.length > 1 ? 'registran' : 'registra'} lluvia. Los ríos pueden crecer y la lluvia puede llegar a la ciudad.`, tag: 'lluvia', level: 'amarilla' });
  L.near = nearSt.length > 0;
  // 3c) Se apagó el aeropuerto (de noche) y llueve en la parte alta, o el satélite ve nubes de lluvia sobre la ciudad
  // (pedido del 4-dic-2026: llovía moderado en el centro con El Guayabo y Ducupalta secos): solo el administrador decide
  const sat = (w.sources || []).find(s => s?.id === 'satelite' && s.ok);
  const satRain = !!(sat && (sat.storm || (sat.stormKm != null && sat.stormKm <= 15) || ((sat.cloudShare ?? 0) >= 70 && (sat.topKm ?? 0) >= 8)));
  const obs = load().alert?.observed, marked = !!(obs && new Date(obs.until) > now);
  const ask = !simulated && (nearSt.length > 0 || satRain) && !rainy && w.ok && w.airportOn === false && !marked;
  if (!first && ask && !L.ask && can('ask')) {
    const why = nearSt.length ? `${nearSt.length > 1 ? 'las estaciones' : 'la estación'} ${nearSt.join(' y ')} ${nearSt.length > 1 ? 'registran' : 'registra'} lluvia en la parte alta` : 'el satélite ve nubes de lluvia sobre la ciudad';
    const m = { title: '¿Llueve en el centro de Santa Rosa?', body: `El aeropuerto no está reportando y ${why}. Confirma si llueve en el centro.`, tag: 'pregunta-lluvia', level: 'amarilla', url: 'admin#lluvia', ask: askToken() };
    L.askAt = now; save(); out.push({ k: 'ask', ...m }); await sendAll(m, { adminOnly: true });
  }
  L.ask = ask;
  // 4) Empezó a llover, la lluvia aumentó (moderada o fuerte) o paró
  const it = Math.min(3, w.intensity || 0), prevInt = L.int ?? 0;
  if (!first && rainy && !L.rain && can('rain')) await fire('rain', { title: `${pre}${it ? INT_TXT[it] : 'Está lloviendo'} en ${w.upland ? 'la parte alta de ' : ''}Santa Rosa`, body: 'Revisa las calles inundadas y las vías alternas antes de salir.', tag: 'lluvia', level: it >= 2 ? 'naranja' : 'amarilla' });
  else if (!first && rainy && L.rain && !storm && it >= 2 && it > prevInt && can('heavier')) await fire('heavier', { title: `${pre}La lluvia aumentó: ${INT_TXT[it].toLowerCase()}`, body: it >= 3 ? 'Las calles bajas se inundan rápido. Evítalas y usa las vías alternas.' : 'Pueden empezar a inundarse las calles bajas. Revisa el mapa antes de salir.', tag: 'lluvia', level: it >= 3 ? 'roja' : 'naranja' });
  if (!first && !rainy && L.rain && can('stop')) await fire('stop', { title: `${pre}Paró la lluvia`, body: 'Las calles pueden seguir con agua un rato. Revisa el mapa antes de salir.', tag: 'lluvia', level: 'normal' });
  L.rain = !!rainy; L.int = rainy ? it : 0; save();
  return out;
}
