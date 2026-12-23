// Step 1 probe: links one WhatsApp device, records what Baileys emits. Never sends anything.
import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import pino from 'pino'
import QRCode from 'qrcode'
import makeWASocket, { BufferJSON, DisconnectReason, useMultiFileAuthState } from '@whiskeysockets/baileys'

process.umask(0o077)
const dir = path.dirname(fileURLToPath(import.meta.url))
const HOST = process.env.PROBE_HOST, PORT = Number(process.env.PROBE_PORT || 8787)
if (!HOST) throw new Error('set PROBE_HOST to the LAN address')
const out = fs.createWriteStream(path.join(dir, 'events.jsonl'), { flags: 'a', mode: 0o600 })
const logger = pino({ level: 'warn' }, pino.destination({ dest: path.join(dir, 'baileys.log'), mode: 0o600 }))

const STEPS = [
  ['sync', 'Link the phone and wait until the counters below stop growing'],
  ['new-1to1', 'Get 2 or 3 new messages in a single chat. Do not open it'],
  ['read-1to1', 'Open that single chat on the phone, then leave it'],
  ['new-group', 'Get 2 or 3 new messages in a group. Do not open it'],
  ['read-group', 'Open that group on the phone, then leave it'],
  ['own-reply', 'Send a message from the phone in any chat'],
  ['mark-unread', 'On the phone, mark a chat as unread (long press), then open it'],
  ['offline', 'Press "Go offline". Get a few messages, read one chat on the phone, then press "Go online"'],
]
const state = { status: 'starting', qr: null, step: null, counts: {}, history: { chats: 0, contacts: 0, messages: 0 }, last: null, done: [] }
let sock, conn = 0, batch = 0, offline = false, retry = 0, timer

const write = (event, data) => {
  state.last = Date.now()
  out.write(JSON.stringify({ t: state.last, conn, batch, step: state.step, event, data }, BufferJSON.replacer) + '\n')
}
const count = (k, n = 1) => { state.counts[k] = (state.counts[k] || 0) + n }

async function connect() {
  clearTimeout(timer)
  const { state: auth, saveCreds } = await useMultiFileAuthState(path.join(dir, 'auth'))
  conn++
  const id = conn
  state.status = 'connecting'
  const s = sock = makeWASocket({ auth, logger, markOnlineOnConnect: false, syncFullHistory: false, getMessage: async () => undefined })
  // Raw receipts: shows how reads made on the phone reach a linked device
  s.ws.on('CB:receipt', n => { count('raw receipt'); write('raw.receipt', { attrs: n.attrs, items: Array.isArray(n.content) ? n.content.map(c => ({ tag: c.tag, n: Array.isArray(c.content) ? c.content.length : 0 })) : null }) })
  s.ev.process(async events => {
    batch++
    for (const [name, data] of Object.entries(events)) {
      if (name === 'creds.update') { await saveCreds(); write(name, { keys: Object.keys(data) }); continue } // never record keys
      if (name === 'connection.update') { if (id === conn) await onConnection(data); continue }
      if (name === 'messaging-history.set') {
        for (const k of ['chats', 'contacts', 'messages']) state.history[k] += data[k]?.length || 0
      }
      count(name, Array.isArray(data) ? data.length : 1)
      write(name, data)
    }
  })
}

async function onConnection(u) {
  const { qr, lastDisconnect, ...rest } = u
  const code = lastDisconnect?.error?.output?.statusCode
  write('connection.update', { ...rest, qr: qr ? true : undefined, code, reason: lastDisconnect?.error?.message })
  if (qr) { state.qr = await QRCode.toDataURL(qr, { width: 340, margin: 2 }); state.status = 'scan the QR code' }
  if (u.connection === 'open') { state.qr = null; state.status = 'connected'; retry = 0; if (process.env.PROBE_DUMP) sock.resyncAppState(['regular_low', 'regular'], false).catch(e => console.error('resync', e.message)) }
  if (u.connection === 'close') {
    state.qr = null
    console.log(new Date().toISOString(), 'closed', code, lastDisconnect?.error?.message)
    if (offline) { state.status = 'offline (on purpose)'; return }
    if ([DisconnectReason.loggedOut, DisconnectReason.connectionReplaced, DisconnectReason.forbidden].includes(code)) { state.status = `stopped by WhatsApp (code ${code})`; return }
    const wait = code === DisconnectReason.restartRequired ? 0 : Math.min(60000, 2000 * 2 ** retry++)
    state.status = `reconnecting (code ${code})`
    timer = setTimeout(() => connect().catch(fail), wait)
  }
}
const fail = e => { state.status = 'error: ' + e.message; console.error(e) }

const page = `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>WhatsApp probe</title>
<style>body{font:16px/1.5 system-ui;max-width:760px;margin:2rem auto;padding:0 1rem;color:#1b1f23;background:#fff}h1{font-size:1.4rem}li{margin:.5rem 0}button{font:inherit;padding:.25rem .7rem;margin-right:.6rem;cursor:pointer}.on{font-weight:600}.done{color:#5b6670}td{padding:.1rem 1.2rem .1rem 0}#st{font-weight:600}</style>
<h1>WhatsApp probe</h1><p>Status: <span id="st" role="status"></span></p><div id="qr"></div>
<p id="how" hidden>On the phone: WhatsApp, Settings, Linked devices, Link a device.</p>
<h2>Checks</h2><p>Press Start just before you do each one.</p><ol id="steps"></ol>
<p><button data-u="offline">Go offline</button><button data-u="online">Go online</button></p>
<h2>Recorded</h2><p id="hist"></p><table id="cnt"></table>
<script>
const $=i=>document.getElementById(i),STEPS=${JSON.stringify(STEPS)};
const post=u=>fetch('/'+u,{method:'POST',headers:{'x-probe':'1'}}).then(tick);
STEPS.forEach(([k,t])=>{const li=document.createElement('li'),b=document.createElement('button'),s=document.createElement('span');b.textContent='Start';b.onclick=()=>post('step/'+k);s.textContent=t;li.id='s-'+k;li.append(b,s);$('steps').append(li)});
document.querySelectorAll('[data-u]').forEach(b=>b.onclick=()=>post(b.dataset.u));
let q;async function tick(){try{const s=await(await fetch('/state')).json();$('st').textContent=s.status;$('how').hidden=!s.qr;
if(s.qr!==q){q=s.qr;$('qr').replaceChildren();if(q){const i=new Image;i.src=q;i.alt='QR code to link WhatsApp';$('qr').append(i)}}
STEPS.forEach(([k])=>{$('s-'+k).className=s.step===k?'on':s.done.includes(k)?'done':''});
$('hist').textContent='History sync: '+s.history.chats+' chats, '+s.history.contacts+' contacts, '+s.history.messages+' messages';
$('cnt').replaceChildren(...Object.entries(s.counts).map(([k,v])=>{const r=document.createElement('tr');[k,v].forEach(x=>{const d=document.createElement('td');d.textContent=x;r.append(d)});return r}))}catch{$('st').textContent='probe not running'}}
tick();setInterval(tick,2000)</script></html>`

http.createServer(async (req, res) => {
  const send = (c, b, t = 'application/json') => { res.writeHead(c, { 'content-type': t, 'cache-control': 'no-store', 'x-frame-options': 'DENY' }); res.end(b) }
  if (req.headers.host !== `${HOST}:${PORT}`) return send(403, '{}')
  if (req.method === 'GET' && req.url === '/') return send(200, page, 'text/html; charset=utf-8')
  if (req.method === 'GET' && req.url === '/state') return send(200, JSON.stringify(state))
  if (req.method === 'POST' && req.headers['x-probe'] === '1') {
    const m = req.url.match(/^\/step\/([a-z0-9-]+)$/)
    if (m && STEPS.some(s => s[0] === m[1])) { state.step = m[1]; state.done = [...new Set([...state.done, m[1]])]; write('marker', m[1]); return send(200, '{}') }
    if (req.url === '/offline') { offline = true; clearTimeout(timer); write('marker', 'go-offline'); state.status = 'offline (on purpose)'; sock?.end(undefined); return send(200, '{}') }
    if (req.url === '/online') { if (offline) { offline = false; write('marker', 'go-online'); connect().catch(fail) } return send(200, '{}') }
  }
  send(404, '{}')
}).listen(PORT, HOST, () => console.log(`http://${HOST}:${PORT}/`))

// Close the socket only: logout() would unlink the device
const quit = () => { offline = true; sock?.end(undefined); setTimeout(() => out.end(() => process.exit(0)), 1500) }
process.on('SIGINT', quit); process.on('SIGTERM', quit)
process.on('unhandledRejection', e => console.error('unhandled', e))
connect().catch(fail)
