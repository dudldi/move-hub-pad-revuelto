import {recorder,downloadReport} from './recorder.js';
import * as vm from './protocol.js';
import {validPad} from './protocol.js';
import {diagnostics} from './diagnosis.js?v=diagnose1';
// LEGO Wireless Protocol v3 - constants
const SERVICE_UUID = '00001623-1212-efde-1623-785feabcd123';
const CHAR_UUID    = '00001624-1212-efde-1623-785feabcd123';

const DEVICE_NAMES = {
  0x0014:'Voltage', 0x0015:'Current', 0x0017:'Hub-LED',
  0x0039:'Accelerometer', 0x003a:'Gyro', 0x003b:'Tilt', 0x003c:'Temperature',
  0x0056:'Antrieb', 0x0057:'Lenkmotor', 0x0058:'Licht', 0x0059:'Fahrmodus'
};
/* Only these device types ever receive a write. Writing to the internal
   sensor ports is known to lock the hub up until it is power cycled. */
const WRITABLE_TYPES = new Set([0x0017, 0x0056, 0x0057, 0x0058]);
const ROLES = ['none','drive','steer','lights','hublight'];

const KNOWN_LAYOUT = {           // verified on 42176, identical hub in 42214 / 42239
  50:{role:'drive', invert:true},
  51:{role:'drive', invert:false},
  52:{role:'steer', invert:false},
  53:{role:'lights',invert:false},
  63:{role:'hublight',invert:false}
};
const HEADLIGHT_MASK = 0x36;     // the four body lights, leaving out LEDs 1 and 4
const BRAKE = 127;               // motor power 127 = brake, 0 = coast

const ERROR_CODES = {
  0x01:'ACK', 0x02:'MACK', 0x03:'buffer overflow', 0x04:'timeout',
  0x05:'command not recognised', 0x06:'invalid parameter (wrong port or unsupported command)',
  0x07:'overcurrent', 0x08:'internal error'
};

// Settings
const $ = id => document.getElementById(id);

const STORE_KEY = 'movehub-pad.revuelto.v2';
const DEFAULTS = {
  maxPower:30, rise:800, limit:35, driveDead:10, direct:false, keyboard:false, turnAssist:50, steerTorque:60, steerHold:true,
  deadzone:8, expo:0,
  invertDrive:false, invertSteer:false, swapSides:false,
  throttleMode:'stick', stickInvert:true,
  lightBrightness:100, hubColour:-1,
  withResponse:true, autoReconnect:true, hexLog:false, padId:'', showRaw:false,
  map:{
    throttle:{kind:'button', index:7, rest:0, span:1},
    brake:   {kind:'button', index:6, rest:0, span:1},
    drive:   {kind:'axis',   index:3, rest:0, span:1},
    steer:   {kind:'axis',   index:0, rest:0, span:1},
    handbrake:{kind:'button', index:2},
    lights:  {kind:'button', index:1},
    stop:    {kind:'button', index:9}
  },
  ports:{}
};

function loadSettings(){
  try{
    const raw = localStorage.getItem(STORE_KEY);
    if(!raw) return structuredClone(DEFAULTS);
    const saved = JSON.parse(raw);
    const merged = Object.assign(structuredClone(DEFAULTS), saved);
    merged.map = Object.assign(structuredClone(DEFAULTS.map), saved.map || {});
    merged.ports = saved.ports || {};
    return merged;
  }catch(err){ return structuredClone(DEFAULTS); }
}
function saveSettings(){
  try{ localStorage.setItem(STORE_KEY, JSON.stringify(S)); }catch(err){ /* private mode */ }
}
const S = loadSettings();
const report=recorder();
let steeringRequested=false;
function requestSteering(){
  if(steeringRequested || !$('autoPosition').checked || hub.sendOnly || !ready() ||
     hub.ports.get(52)?.type!==87 || hub.ports.get(54)?.type!==89) return;
  steeringRequested=true;
  tx.send('pos52',vm.position(52));
  report.add('position-request',{port:52});
}
$('exportReport').onclick=()=>{
  if(running || calibrating || !report.size) return;
  try{
    downloadReport(report.snapshot());
    $('exportStatus').textContent='Download angefordert. Datei unter Downloads prüfen.';
  }catch{
    $('exportStatus').textContent='Download fehlgeschlagen. Tab offen lassen und erneut versuchen.';
  }
};

// Log
const logEl = $('log');
const logLines = [];
function log(text, kind){
  const stamp = new Date().toTimeString().slice(0,8);
  logLines.push(stamp + '  ' + text);
  if(logLines.length > 400) logLines.shift();
  const row = document.createElement('div');
  if(kind) row.className = kind;
  if(kind==='bad' || kind==='good') $('notice').textContent=text;
  const t = document.createElement('span');
  t.className = 't'; t.textContent = stamp + '  ';
  row.append(t, document.createTextNode(text));
  logEl.append(row);
  while(logEl.childElementCount > 400) logEl.firstElementChild.remove();
  logEl.scrollTop = logEl.scrollHeight;
}
const hex = bytes => Array.from(bytes, b => b.toString(16).padStart(2,'0')).join(' ');

// Write queue
// One GATT write may be in flight at a time, otherwise the browser
// throws "GATT operation already in progress". Commands are keyed, so a
// newer value for the same port replaces a queued older one instead of
// piling up behind it, and each key is rate limited to stay inside the
// BLE connection interval.
const tx = {
  char:null, pending:new Map(), last:new Map(), running:false, timer:0,
  sent:0, failed:0, canWriteWithoutResponse:false,

  attach(characteristic){
    this.char = characteristic;
    this.canWriteWithoutResponse = !!characteristic.properties.writeWithoutResponse;
    this.pending.clear(); this.last.clear();
  },
  detach(){ this.char = null; this.pending.clear(); clearTimeout(this.timer); },

  send(key, data, opts){
    if(!this.char) return;
    const o = opts || {};
    this.pending.set(key, {data, rate:o.rate == null ? 35 : o.rate, urgent:!!o.urgent});
    this.pump();
  },

  async pump(){
    if(this.running || !this.char) return;
    this.running = true;
    try{
      while(this.pending.size && this.char){
        const now = performance.now();
        let key = null, wait = Infinity;
        for(const [k, item] of this.pending){
          const due = item.urgent ? 0 : (this.last.get(k) || 0) + item.rate - now;
          if(due <= 0){ key = k; break; }
          wait = Math.min(wait, due);
        }
        if(key === null){
          clearTimeout(this.timer);
          this.timer = setTimeout(() => this.pump(), Math.max(4, wait));
          break;
        }
        const item = this.pending.get(key);
        this.pending.delete(key);
        this.last.set(key, now);
        await this.write(item.data);
      }
    } finally {
      this.running = false;
    }
  },

  async write(data){
    const characteristic = this.char;
    if(!characteristic) return;
    report.add('tx',{hex:hex(data)});
    if(S.hexLog) log('TX  ' + hex(data));
    try{
      if(S.withResponse || !this.canWriteWithoutResponse) await characteristic.writeValue(data);
      else await characteristic.writeValueWithoutResponse(data);
      this.sent++;
    }catch(err){
      this.failed++;
      report.add('write-error',{name:err?.name,hex:hex(data)});
      const message = String(err && err.message || err);
      if(this.char!==characteristic) return;
      if(/disconnect/i.test(message)){ this.detach(); onLinkLost('write fehlgeschlagen · ' + message); }
      else {
        if(characteristic===this.char && (running || calibrating)) abort('Schreibfehler');
        log('Schreibfehler '+message,'bad');
      }
    }
    updateTxStats();
  }
};

// Frame builders
const frame = {
  motorPower:(port, power) => new Uint8Array([0x08,0x00,0x81,port,0x11,0x51,0x00, power & 0xff]),
  headlights:(port, mask, brightness) => new Uint8Array([0x09,0x00,0x81,port,0x11,0x51,0x00, mask, brightness]),
  hubLight:(port, colour) => new Uint8Array([0x08,0x00,0x81,port,0x11,0x51,0x00, colour]),
  hubProperty:(property, operation) => new Uint8Array([0x05,0x00,0x01, property, operation]),
  hubAction:(action) => new Uint8Array([0x04,0x00,0x02, action])
};

// Hub connection
const hub = {
  device:null, server:null, connected:false, sendOnly:false,
  ports:new Map(), battery:null, manualDisconnect:false, scanStage:0, reconnects:0
};

async function connectHub(){
  if(!navigator.bluetooth){
    log('Web Bluetooth fehlt. Android Chrome über HTTPS verwenden.', 'bad');
    setState('Bluetooth fehlt', 'In Chrome über HTTPS öffnen.', 'err');
    return;
  }
  const strategies = [
    {label:'service filter', options:{filters:[{services:[SERVICE_UUID]}]}},
    {label:'name filter',    options:{filters:[{namePrefix:'Technic'},{namePrefix:'LEGO'},{namePrefix:'Move'}], optionalServices:[SERVICE_UUID]}},
    {label:'all devices',    options:{acceptAllDevices:true, optionalServices:[SERVICE_UUID]}}
  ];
  const strategy = strategies[Math.min(hub.scanStage, strategies.length - 1)];
  log('Suche Hub (' + strategy.label + '). Grünen Knopf drücken, bis er blinkt.');
  let device;
  try{
    device = await navigator.bluetooth.requestDevice(strategy.options);
  }catch(err){
    hub.scanStage = Math.min(hub.scanStage + 1, strategies.length - 1);
    log('Kein Gerät gewählt (' + (err && err.name || 'error') + '). Erneut verbinden für andere Suchfilter.', 'bad');
    return;
  }
  hub.scanStage = 0;
  if(device !== hub.device) device.addEventListener('gattserverdisconnected', () => {if(device===hub.device) onLinkLost('Hub getrennt')});
  hub.device = device;
  hub.manualDisconnect = false;
  await openLink(device);
}

async function openLink(device){
  setState('Verbinde…', device.name || 'hub');
  for(let attempt = 1; attempt <= 4; attempt++){
    try{
      const server = await device.gatt.connect();
      const service = await server.getPrimaryService(SERVICE_UUID);
      const characteristic = await service.getCharacteristic(CHAR_UUID);
      hub.server = server;
      report.begin();
      steeringRequested=false;
      tx.attach(characteristic);
      hub.sendOnly = true;
      try{

        characteristic.removeEventListener('characteristicvaluechanged', onNotification);
        characteristic.addEventListener('characteristicvaluechanged', onNotification);
        await characteristic.startNotifications();
        hub.sendOnly = false;
      }catch(err){
        log('Keine Rückmeldungen. Nur manueller Direktbetrieb möglich.', 'bad');
      }
      hub.connected = true;
      report.add('connected',{sendOnly:hub.sendOnly});
      report.configuration(S);
      requestSteering();
      hub.reconnects = 0;
      safety.lock('Verbunden');
      tx.send('info-type', frame.hubProperty(0x0b, 0x05), {urgent:true});
      tx.send('info-fw',   frame.hubProperty(0x03, 0x05), {urgent:true});
      tx.send('battery',   frame.hubProperty(0x06, 0x02), {urgent:true});
      applyHubColour();
      log('Verbunden mit ' + (device.name || 'hub') + (hub.sendOnly ? ' (send-only)' : ''), 'good');
      log('Fahrt gesperrt bis zur Freigabe.');
      refreshUI();
      return;
    }catch(err){
      log('Verbindungsversuch ' + attempt + ' fehlgeschlagen · ' + (err && err.message || err), 'bad');
      if(attempt === 4){
        setState('Keine Verbindung', 'LEGO-App schließen und Hub neu starten.', 'err');
        return;
      }
      await sleep(400 * attempt);
    }
  }
}

function closeLink(reason){
  if(hub.connected) report.add('disconnected',{manual:hub.manualDisconnect});
  tx.detach(); abort(reason); diag.reset(); hub.battery=null; clearTimeout(coastTimer);
  hub.connected = false;
  hub.ports.clear();
  tx.detach();
  lights.on = false;
  lastSent.clear();
  safety.lock(reason);
  refreshUI();
  renderPorts();
}

function onLinkLost(reason){
  if(!hub.connected) return;
  closeLink('Getrennt');
  log('Verbindung verloren · ' + reason, 'bad');
  if(S.autoReconnect && !hub.manualDisconnect && hub.device && hub.reconnects < 5){
    hub.reconnects++;
    log('Neuer Versuch (' + hub.reconnects + '/5)…');
    setTimeout(() => { if(!connecting && !hub.connected && !hub.manualDisconnect && foreground()){connecting=true;openLink(hub.device).finally(()=>{connecting=false})} }, 800 * hub.reconnects);
  }
}

async function disconnectHub(){
  hub.manualDisconnect = true;
  if(hub.connected){
    stopEverything('disconnecting');
    await sleep(120);
    tx.send('bye', frame.hubAction(0x02), {urgent:true});
    await sleep(150);
  }
  try{ if(hub.server && hub.server.connected) hub.server.disconnect(); }catch(err){ /* already gone */ }
  closeLink('Getrennt');
  log('Verbindung getrennt.');
}

// Incoming messages
function onNotification(event){
  if(event.target!==tx.char) return;
  const value = event.target.value;
  const data = new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  report.add('rx',{hex:hex(data)});
  if(S.hexLog) log('RX  ' + hex(data));
  if(data.length<5 || data[0]!==data.length) return;
  if(data[2]===5) report.add('hub-error',{command:data[3],code:data[4]});
  diag.receive(data);
  if(data[2]===130 && data[3]===54){
    if(data[4]&4) abort('Hub hat Befehl verworfen');
    else if(data[4]&2){ ack++; lastFeedback=performance.now(); }
  }
  switch(data[2]){
    case 0x01: onHubProperty(data); break;
    case 0x04: onPortAttached(data); break;
    case 0x05: onHubError(data); break;
    default: break;
  }
}

function onHubProperty(data){
  const property = data[3];
  if(property===3) report.add('firmware',{hex:hex(data.slice(5))});
  if(property === 0x06){
    hub.battery = data[5];
    refreshUI();
  }else if(property === 0x0b){
    const id = data[5];
    log('Hub-Typ 0x' + id.toString(16) + (id === 0x84 ? ' (Technic Move Hub)' : ''));
  }else if(property === 0x03){
    log('Firmware ' + hex(data.slice(5)));
  }
}

function onPortAttached(data){
  const port = data[3];
  const event = data[4];
  if(event === 0x00){
    abort('Port getrennt'); hub.ports.delete(port);
    renderPorts();
    return;
  }
  const type = data[5] | (data[6] << 8);
  hub.ports.set(port, {type});
  report.add('port',{port,deviceType:type});
  requestSteering();
  if(!S.ports[port]){
    const known = KNOWN_LAYOUT[port];
    if(known && DEVICE_NAMES[type]) S.ports[port] = {role:known.role, invert:known.invert};
    else if(type === 0x0056) S.ports[port] = {role:'drive', invert:false};
    else if(type === 0x0057) S.ports[port] = {role:'steer', invert:false};
    else if(type === 0x0058) S.ports[port] = {role:'lights', invert:false};
    else if(type === 0x0017) S.ports[port] = {role:'hublight', invert:false};
    saveSettings();
  }
  renderPorts();
}

function onHubError(data){
  if((running || calibrating) && [0x81,0x41,0x21].includes(data[3])) abort('Hub-Fehler');
  const command = data[3], code = data[4];
  log('Hub lehnt Befehl ab · 0x' + command.toString(16) + ': ' + (ERROR_CODES[code] || ('code 0x' + code.toString(16))), 'bad');
}

// Port helpers
function portsWithRole(role){
  const found = [];
  for(const port of Object.keys(S.ports).map(Number).sort((a,b) => a - b)){
    if(S.ports[port] && S.ports[port].role === role) found.push(port);
  }
  return found;
}
function mayWrite(port){
  const detected = hub.ports.get(port);
  if(!detected) return hub.sendOnly && KNOWN_LAYOUT[port]?.role===S.ports[port]?.role;               // send-only mode trusts the manual assignment
  return WRITABLE_TYPES.has(detected.type) &&
    S.ports[port]?.role===({86:'drive',87:'steer',88:'lights',23:'hublight'})[detected.type];
}
function sendMotor(port, power, opts){
  if(!mayWrite(port) || !['drive','steer'].includes(S.ports[port]?.role)) return;
  tx.send('p' + port, frame.motorPower(port, clampPower(power)), opts);
}
function clampPower(power){
  if(power === BRAKE) return BRAKE;
  return clamp(Math.round(power), -100, 100);
}

// Driving
const lastSent = new Map();
const lights = {on:false};
let steerLastValue = 0, steerLastChange = 0;

function sendIfChanged(port, power, opts){
  const value = clampPower(power);
  if(lastSent.get(port) === value) return;
  lastSent.set(port, value);
  sendMotor(port, value, opts);
}

function directDrive(input){
  const drivePorts = portsWithRole('drive');
  const steerPorts = portsWithRole('steer');

  const command = clamp(input.throttle - input.brake, -1, 1) * (S.invertDrive ? -1 : 1);
  const steer = clamp(input.steer, -1, 1) * (S.invertSteer ? -1 : 1);

  if(input.brakeHold){
    for(const port of drivePorts) sendIfChanged(port, BRAKE);
  }else{
    let sideA = command * S.maxPower;
    let sideB = sideA;
    const inner = 1 - (S.turnAssist / 100) * Math.abs(steer);
    if(steer > 0) sideB *= inner; else if(steer < 0) sideA *= inner;
    if(S.swapSides){ const swap = sideA; sideA = sideB; sideB = swap; }

    drivePorts.forEach((port, index) => {
      const value = (index === 0 ? sideA : sideB) * (S.ports[port].invert ? -1 : 1);
      sendIfChanged(port, value);
    });
  }

  const now = performance.now();
  if(Math.abs(steer - steerLastValue) > 0.04){ steerLastValue = steer; steerLastChange = now; }
  let torque = S.steerTorque;
  if(S.steerHold && now - steerLastChange > 400) torque *= 0.5;
  for(const port of steerPorts){
    sendIfChanged(port, steer * torque * (S.ports[port].invert ? -1 : 1));
  }
}

function setLights(on){
  lights.on = on;
  if(native()){
    if(calibrated && !running && !calibrating) tx.send('vm',vm.command(0,0,on?0:4));
    refreshUI(); return;
  }
  const brightness = on ? S.lightBrightness : 0;
  for(const port of portsWithRole('lights')){
    if(!mayWrite(port)) continue;
    tx.send('l' + port, frame.headlights(port, HEADLIGHT_MASK, brightness), {urgent:true});
  }
  refreshUI();
}

function applyHubColour(){
  if(S.hubColour < 0) return;
  for(const port of portsWithRole('hublight')){
    if(!mayWrite(port)) continue;
    tx.send('h' + port, frame.hubLight(port, S.hubColour), {urgent:true});
  }
}

const diag=diagnostics($('measure'),log,report.add);
let running=false, calibrating=false, calibrated=false, epoch=0, owner=null;
let speed=0, lastTick=0, lastFrame=0, ack=0, coastTimer, lastFeedback=0;
const native=()=>!S.direct;
const padKey=p=>p ? p.index+'|'+p.id : 'keyboard';
const foreground=()=>!document.hidden && document.hasFocus();
function neutral(input){
  return !input.throttle && !input.brake && !input.steer && !input.brakeHold;
}
function allowed(p){
  return foreground() && (S.keyboard ? !p : validPad(p,S)) &&
    !pressed(p,S.map.stop) && !keys.has('Space');
}
function ready(){
  return hub.connected && !hub.manualDisconnect && !learning && !running && !calibrating;
}
function stopEverything(reason){
  $('wheelsFree').checked=false;
  const active=running || calibrating;
  if(calibrating) calibrated=false;
  epoch++; running=calibrating=false; speed=0; owner=null;
  keys.clear();
  safety.lock(reason);
  if(!active) return;
  report.add('stop',{reason});
  tx.pending.clear();
  lastSent.clear();
  diag.target(0,0);
  if(native()){
    tx.send('vm',vm.command(0,0,lights.on?1:5),{urgent:true});
  }else{
    for(const p of portsWithRole('drive')) sendMotor(p,BRAKE,{urgent:true});
    for(const p of portsWithRole('steer')) sendMotor(p,0,{urgent:true});
    const ports=portsWithRole('drive');
    coastTimer=setTimeout(()=>{
      if(!running) for(const p of ports) sendMotor(p,0,{urgent:true});
    },400);
  }
  log(reason,'bad');
}
const safety={locked:true,reason:'Gesperrt',lock(reason){this.locked=true;this.reason=reason}};
function abort(reason){
  stopEverything(reason);
  calibrated=false;
}
async function calibrate(){
  if(!ready() || !native() || hub.ports.get(54)?.type!==89 || hub.sendOnly){
    log('Fahrmodus an Port 54 nicht erkannt. Anschlüsse prüfen.','bad'); return;
  }
  if(!$('wheelsFree').checked) return;
  $('wheelsFree').checked=false;
  const p=currentGamepad();
  if(!allowed(p) || !neutral(readInput(p))) return log('Controller aktivieren und loslassen.','bad');
  $('notice').textContent='';
  const ticket=++epoch;
  lastFrame=performance.now(); owner=padKey(p); calibrating=true; calibrated=false;
  diag.stateReset();
  report.configuration(S);
  report.add('calibration-start');
  const check=()=>{
    if(ticket!==epoch || !hub.connected || !foreground() || performance.now()-lastFrame>300) throw Error('Kalibrierung abgebrochen');
  };
  async function step(bytes,ms,needAck=false){
    check();
    const before=ack;
    report.add('calibration-step',{hex:hex(bytes),waitMs:ms,needAck});
    if(!tx.char) throw Error('Verbindung fehlt');
    tx.send('vm',bytes,{urgent:true});
    const end=performance.now()+1200;
    while(tx.running || tx.pending.has('vm')){
      await sleep(15); check();
      if(performance.now()>end) throw Error('Bluetooth-Zeitüberschreitung');
    }
    await sleep(ms); check();
    if(needAck && ack===before) throw Error('Abschlussmeldung fehlt');
  }
  try{
    await step(vm.subscribe,400);
    await step(vm.query,600);
    if(diag.state===2){
      await step(vm.halt,600);
      await step(vm.start,1000);
    }else if(diag.state!==1) throw Error('Unbekannter Startzustand. Neu verbinden.');
    await step(vm.arm,700,true);
    await step(vm.command(0,0,16),1600,true);
    await step(vm.command(0,0,8),2600,true);
    await step(vm.command(0,0,4),300,true);
    report.add('calibration-commands-confirmed');
    calibrating=false; calibrated=true; lights.on=false;
    safety.lock('Mitte prüfen'); refreshUI();
    log('Sequenz bestätigt. Geradeausstellung am Modell prüfen.','good');
  }catch(e){
    if(ticket===epoch) abort(e.message);
    log(e.message,'bad');
  }
}
$('calibrate').onclick=calibrate;
$('enable').onclick=()=>{
  const pad=currentGamepad();
  if(tx.running || tx.pending.size || !ready() || !allowed(pad) || !neutral(readInput(pad))){
    log('Verbindung, Controller und Neutralstellung prüfen.','bad'); return;
  }
  if(native()?!calibrated:!portsWithRole('drive').some(mayWrite)){log('Antriebsanschlüsse prüfen','bad');return;}
  clearTimeout(coastTimer);
  lastSent.clear();
  $('notice').textContent='';
  report.configuration(S);
  report.add('enabled',{native:native(),controller:pad?padName(pad):'keyboard'});
  owner=padKey(pad); running=true; safety.locked=false;
  lastFeedback=lastFrame=performance.now(); lastTick=0;
};
$('positions').onclick=()=>{
  if(ready() && !hub.sendOnly) diag.request(hub.ports,(k,d)=>tx.send(k,d));
};
function drive(input){
  const now=performance.now();
  if(now-lastTick<48) return;
  if(native() && now-lastFeedback>800){abort('Hub-Feedback fehlt');return}
  speed=input.brakeHold?0:vm.ramp(speed,input.throttle-input.brake,lastTick?now-lastTick:50,S.rise);
  lastTick=now;
  const v=speed*S.maxPower*(S.invertDrive?-1:1);
  const s=input.steer*S.limit*(S.invertSteer?-1:1);
  const target=native()?s:input.steer*S.steerTorque*(S.invertSteer?-1:1);
  report.add('target',{speed:Math.round(v),steering:Math.round(target),brake:input.brakeHold});
  diag.target(v,target);
  if(native()){
    tx.send('vm',vm.command(v,s,(lights.on?0:4)+(input.brakeHold?1:0)),{urgent:true});
  }else directDrive({...input,throttle:Math.max(speed,0),brake:Math.max(-speed,0)});
}
setInterval(()=>{
  if((running || calibrating) && performance.now()-lastFrame>300) stopEverything('Eingabepause');
},100);

// Gamepad and keyboard input
const keys = new Set();
let learning = null;

function listGamepads(){
  const pads = navigator.getGamepads ? navigator.getGamepads() : [];
  return Array.from(pads).filter(pad => pad && pad.connected);
}
function looksLikeGamepad(pad){
  return pad.mapping === 'standard' || (pad.axes.length >= 2 && pad.buttons.length >= 8);
}
function currentGamepad(){
  const pads = listGamepads();
  if(!pads.length) return null;
  if(S.padId){
    const chosen = pads.find(pad => pad.id === S.padId);
    return chosen || null;
  }
  return pads.find(pad => pad.mapping === 'standard') || pads.find(looksLikeGamepad) || pads[0];
}

// Older browsers report gamepad buttons as plain numbers instead of GamepadButton objects
const buttonValue = button => (typeof button === 'object' ? button.value : button);

function readBinding(pad, binding){
  if(!pad || !binding) return 0;
  if(binding.kind === 'axis') return pad.axes[binding.index] || 0;
  const button = pad.buttons[binding.index];
  return button ? buttonValue(button) : 0;
}
// Scales a raw reading by its taught rest position and span; low is 0 for triggers, -1 for sticks
function readScaled(pad, binding, low){
  const raw = readBinding(pad, binding);
  return clamp((raw - (binding.rest || 0)) / (binding.span || 1), low, 1);
}
function pressed(pad, binding){
  if(!pad || !binding) return false;
  const button = pad.buttons[binding.index];
  return !!(button && (typeof button === 'object' ? button.pressed : button > 0.5));
}

function shapeAxis(value,driveAxis=false){
  const dead = (driveAxis?S.driveDead:S.deadzone) / 100;
  const magnitude = Math.abs(value);
  if(magnitude < dead) return 0;
  const scaled = (magnitude - dead) / (1 - dead);
  const expo = driveAxis?0:S.expo / 100;
  const curved = (1 - expo) * scaled + expo * scaled * scaled * scaled;
  return Math.sign(value) * clamp(curved, 0, 1);
}

function readInput(pad){
  const useStick = S.throttleMode === 'stick' || S.throttleMode === 'both';
  const useTriggers = S.throttleMode === 'triggers' || S.throttleMode === 'both';
  let value = 0;
  if(useStick){
    value = shapeAxis(readScaled(pad, S.map.drive, -1),true) * (S.stickInvert ? -1 : 1);
  }
  if(useTriggers){
    const triggers = readScaled(pad, S.map.throttle, 0) - readScaled(pad, S.map.brake, 0);
    if(Math.abs(triggers) > Math.abs(value)) value = triggers;
  }
  let throttle = Math.max(value, 0);
  let brake = Math.max(-value, 0);
  let steer = shapeAxis(readScaled(pad, S.map.steer, -1));
  const brakeHold = pressed(pad, S.map.handbrake) || keys.has('KeyB');
  if(keys.has('KeyW')) throttle = Math.max(throttle, 1);
  if(keys.has('KeyS')) brake = Math.max(brake, 1);
  if(keys.has('KeyA')) steer = -1;
  if(keys.has('KeyD')) steer = 1;
  return {throttle, brake, steer, brakeHold};
}

// Teaching an input
function startLearning(target, label){
  if(learning || calibrating) return; stopEverything('Anlernen');
  const pad = currentGamepad();
  if(!pad){
    log('Zur Erkennung eine Taste drücken.', 'bad');
    $('map' + cap(target)).textContent = 'Kein Controller';
    setTimeout(describeMapping, 2000);
    return;
  }
  setTeachButton(target, true);
  const isButtonOnly = (target === 'lights' || target === 'stop' || target === 'handbrake');
  learning = {
    target, label, isButtonOnly, until: performance.now() + 3000,
    axes: pad.axes.map(v => ({rest:v, min:v, max:v})),
    buttons: pad.buttons.map(b => ({rest:buttonValue(b), min:buttonValue(b), max:buttonValue(b)}))
  };
  log('Lerne ' + label + ' · drei Sekunden bewegen.');
  setState('Lerne ' + label, 'Voll bewegen und loslassen.', 'lock');
}
function stepLearning(pad){
  if(!learning || !pad) return;
  pad.axes.forEach((value, i) => {
    const slot = learning.axes[i];
    if(!slot) return;
    slot.min = Math.min(slot.min, value);
    slot.max = Math.max(slot.max, value);
  });
  pad.buttons.forEach((button, i) => {
    const slot = learning.buttons[i];
    if(!slot) return;
    const value = buttonValue(button);
    slot.min = Math.min(slot.min, value);
    slot.max = Math.max(slot.max, value);
  });
  if(performance.now() < learning.until) return;

  let best = null;
  if(!learning.isButtonOnly){
    learning.axes.forEach((slot, i) => {
      const range = slot.max - slot.min;
      if(!best || range > best.range) best = {kind:'axis', index:i, range, slot};
    });
  }
  learning.buttons.forEach((slot, i) => {
    const range = slot.max - slot.min;
    if(!best || range > best.range) best = {kind:'button', index:i, range, slot};
  });

  const target = learning.target, label = learning.label;
  learning = null;
  setTeachButton(target, false);

  if(!best || best.range < 0.3){
    log('Zu wenig Bewegung · ' + label + ' unverändert.', 'bad');
    refreshUI();
    return;
  }
  if(target === 'lights' || target === 'stop' || target === 'handbrake'){
    S.map[target] = {kind:'button', index:best.index};
    log('Zugeordnet · ' + label + ' auf Taste ' + best.index, 'good');
  }else if(target === 'steer' || target === 'drive'){
    const centre = (best.slot.max + best.slot.min) / 2;
    S.map[target] = {kind:best.kind, index:best.index, rest:best.slot.rest, span:Math.max(best.slot.max - centre, 0.2)};
    log('Zugeordnet · ' + label + ' auf ' + best.kind + ' ' + best.index, 'good');
  }else{
    S.map[target] = {kind:best.kind, index:best.index, rest:best.slot.rest, span:Math.max(best.range, 0.2)};
    log('Zugeordnet · ' + label + ' auf ' + best.kind + ' ' + best.index, 'good');
  }
  saveSettings();
  describeMapping();
  refreshUI();
}

// Main loop
let previousLightsButton = false;

function loop(){
  requestAnimationFrame(loop);
  try{
    const pad=currentGamepad();
    const now=performance.now();
    if((running || calibrating) && (now-lastFrame>300 || !allowed(pad) || owner!==padKey(pad))){
      stopEverything('Controller, Fokus oder Eingabe verloren');
    }
    lastFrame=now;
    if($('live').textContent!==$('measure').textContent) $('live').textContent=$('measure').textContent;
    $('autoPosition').disabled=hub.connected;
    $('exportReport').disabled=!report.size || running || calibrating;
    if(report.size){
      const status=report.status(hub.connected);
      if(status) $('recordStatus').textContent=status;
    }
    updatePadPill(pad);
    if(learning){
      if(!pad){setTeachButton(learning.target,false); learning=null}
      else stepLearning(pad);
      return;
    }
    const input=readInput(pad);
    if(hub.connected) report.sample(pad,input,calibrating?'calibration':running?'drive':'idle');
    if(![input.throttle,input.brake,input.steer].every(Number.isFinite)) throw Error();
    if(calibrating && !neutral(input)) abort('Eingabe während Kalibrierung');
    showTelemetry(input);
    if(S.showRaw) renderRaw(pad,input);
    const down=pressed(pad,S.map.lights);
    if(down && !previousLightsButton && hub.connected && (!native() || calibrated) && !calibrating) setLights(!lights.on);
    previousLightsButton=down;
    $('wheelsFree').disabled=!ready() || !native() || hub.ports.get(54)?.type!==89;
    if($('wheelsFree').disabled) $('wheelsFree').checked=false;
    $('calibrate').disabled=$('wheelsFree').disabled || !$('wheelsFree').checked;
    $('btnLights').disabled=!hub.connected || (native() && !calibrated);
    $('positions').disabled=!ready() || hub.sendOnly;
    $('enable').disabled=!ready() || (native() && !calibrated);
    $('enable').textContent=native()?'Mitte bestätigen & freigeben':'Direktbetrieb freigeben';
    if(!hub.connected) return;
    if((running || calibrating) && !hub.server?.connected){onLinkLost('GATT getrennt');return}
    if(running) drive(input);
    showState(input);
  }catch{stopEverything('Ungültige Eingabe');}
}

function emergencyStop(){
  if(!hub.connected) return;
  stopEverything('Gestoppt');
  log('Notstopp.', 'bad');
}

// UI
const telemetry = {
  valSteer:$('valSteer'), barSteer:$('barSteer'),
  valThrottle:$('valThrottle'), barThrottle:$('barThrottle'),
  valBrake:$('valBrake'), barBrake:$('barBrake')
};
function showTelemetry(input){
  const steerPercent = Math.round(input.steer * 100);
  telemetry.valSteer.textContent = steerPercent;
  telemetry.barSteer.style.transform = 'scaleX(' + (steerPercent / 100) + ')';
  telemetry.valThrottle.textContent = Math.round(input.throttle * 100);
  telemetry.barThrottle.style.transform = 'scaleX(' + input.throttle + ')';
  telemetry.valBrake.textContent = Math.round(input.brake * 100);
  telemetry.barBrake.style.transform = 'scaleX(' + input.brake + ')';
}

let rawNextUpdate = 0;
function renderRaw(pad, input){
  const now = performance.now();
  if(now < rawNextUpdate) return;
  rawNextUpdate = now + 100;
  const box = $('rawInput');
  if(!pad){ box.textContent = 'Kein Controller aktiv.'; return; }
  const axes = pad.axes.map((value, index) => 'Achse ' + index + ': ' + value.toFixed(2)).join('   ');
  const active = pad.buttons
    .map((button, index) => ({index, value:buttonValue(button)}))
    .filter(entry => entry.value > 0.05)
    .map(entry => 'Taste ' + entry.index + ': ' + entry.value.toFixed(2)).join('   ');
  box.textContent =
    pad.id + '\n' +
    'Belegung · ' + (pad.mapping || 'non-standard') + '   Steuerung · ' + S.throttleMode +
    '   Fahrt · ' + S.map.drive.kind + ' ' + S.map.drive.index + '\n' +
    axes + '\n' +
    (active || 'keine Taste gedrückt') + '\n' +
    'Vorwärts ' + input.throttle.toFixed(2) +
    '   Rückwärts ' + input.brake.toFixed(2) +
    '   Lenkung ' + input.steer.toFixed(2) +
    '   Bremse ' + (input.brakeHold ? 'aktiv' : 'aus');
}

function showState(input){
  if(safety.locked){
    setState(calibrating?'Kalibrierung läuft':safety.reason,
      calibrating?'Räder frei halten':native() && !calibrated?'Aufbocken, freie Räder bestätigen und kalibrieren':'Sticks loslassen und Fahrt freigeben','lock');
  }else if(input.brakeHold){
    setState('Bremse', 'Antrieb gestoppt.', 'err');
  }else{
    const moving = Math.abs(input.throttle - input.brake) > 0.02;
    setState(moving ? 'Fahren' : 'Bereit', hub.device && hub.device.name ? hub.device.name : '', 'live');
  }
}
function setState(text, hint, kind){
  const line = $('stateLine');
  line.className = 'state' + (kind ? ' ' + kind : '');
  line.firstChild.textContent = text + ' ';
  $('stateHint').textContent = hint || '';
}

let padLabelShown = '', padListShown = '';
function updatePadPill(pad){
  const pads = listGamepads();
  const signature = pads.map(entry => entry.id).join('|');
  if(signature !== padListShown){
    padListShown = signature;
    renderPadOptions(pads);
  }
  const label = pad ? padName(pad) : 'Kein Controller';
  if(label === padLabelShown) return;
  padLabelShown = label;
  const pill = $('pillPad');
  pill.className = 'pill ' + (pad ? 'on' : 'warn');
  pill.querySelector('span').textContent = label;
}

function renderPadOptions(pads){
  const select = $('padPick');
  select.textContent = '';
  const auto = document.createElement('option');
  auto.value = ''; auto.textContent = 'Automatisch wählen';
  select.append(auto);
  for(const pad of pads){
    const option = document.createElement('option');
    option.value = pad.id;
    option.textContent = padName(pad) + (pad.mapping === 'standard' ? '' : ' (non-standard)');
    select.append(option);
  }
  select.value = pads.some(pad => pad.id === S.padId) ? S.padId : '';
}
function padName(pad){
  const id = pad.id || 'Gamepad';
  if(/dualsense|054c/i.test(id)) return 'DualSense';
  if(/xbox|045e/i.test(id)) return 'Xbox pad';
  return id.length > 22 ? id.slice(0,22) + '…' : id;
}

function refreshUI(){
  $('setDirect').disabled=hub.connected;
  const pill = $('pillHub');
  pill.className = 'pill ' + (hub.connected ? 'on' : 'warn');
  pill.querySelector('span').textContent = hub.connected
    ? (hub.sendOnly ? 'Hub (send-only)' : 'Hub verbunden')
    : 'Hub offline';

  const battery = $('pillBat');
  battery.className = 'pill' + (hub.battery == null ? ' warn'
    : hub.battery <= 10 ? ' crit'
    : hub.battery <= 20 ? ' low'
    : ' on');
  battery.querySelector('span').textContent = hub.battery == null ? 'Battery -' : 'Akku ' + hub.battery + '%';

  $('btnConnect').disabled = hub.connected;
  $('btnConnect').textContent = hub.connected ? 'Verbunden' : 'Verbinden';
  $('btnDisconnect').disabled = !hub.connected;
  $('btnLights').disabled = !hub.connected || (native() && !calibrated);
  $('btnLights').textContent = lights.on ? 'Licht an' : 'Licht aus';
  if(!hub.connected) setState('Getrennt', 'Grünen Knopf bis zum Blinken drücken, dann verbinden.');
}

function updateTxStats(){
  $('txStats').textContent = 'Gesendet ' + tx.sent + ' · Fehler ' + tx.failed;
}

const cap = text => text[0].toUpperCase() + text.slice(1);
function describeMapping(){
  const describe = (binding) => binding ? (binding.kind==='axis'?'Achse ':'Taste ') + binding.index : '-';
  for(const target of Object.keys(S.map)){
    const output = $('map' + cap(target));
    if(output) output.textContent = describe(S.map[target]);
  }
}
function setTeachButton(target, active){
  const button = $('learn' + cap(target));
  button.disabled = active;
  button.textContent = active ? 'Bewegen…' : 'Lernen';
}

function renderPorts(){
  const body = $('portRows');
  body.textContent = '';
  const ports = new Set([...hub.ports.keys(), ...Object.keys(S.ports).map(Number)]);
  if(!ports.size){
    const row = body.insertRow();
    const cell = row.insertCell();
    cell.colSpan = 5; cell.className = 'num';
    cell.textContent = 'Noch keine Meldung.';
    return;
  }
  for(const port of [...ports].sort((a,b) => a - b)){
    const detected = hub.ports.get(port);
    const assigned = S.ports[port] || {role:'none', invert:false};
    const row = body.insertRow();

    row.insertCell().textContent = port;
    const type = row.insertCell();
    type.className = 'num';
    type.textContent = detected ? (DEVICE_NAMES[detected.type] || ('type 0x' + detected.type.toString(16))) : 'unbekannt';

    const roleCell = row.insertCell();
    const select = document.createElement('select');
    for(const role of ROLES){
      const option = document.createElement('option');
      option.value = role; option.textContent = ({none:'Aus',drive:'Antrieb',steer:'Lenkung',lights:'Licht',hublight:'Hub-LED'})[role];
      if(role === assigned.role) option.selected = true;
      select.append(option);
    }
    select.addEventListener('change', () => {
      S.ports[port] = {...(S.ports[port] || assigned), role:select.value};
      lastSent.delete(port);
      saveSettings(); renderPorts();
    });
    roleCell.append(select);

    const invertCell = row.insertCell();
    const invert = document.createElement('input');
    invert.type = 'checkbox';
    invert.checked = !!assigned.invert;
    invert.addEventListener('change', () => {
      S.ports[port] = {...(S.ports[port] || assigned), invert:invert.checked};
      lastSent.delete(port);
      saveSettings(); renderPorts();
    });
    invertCell.append(invert);

    const testCell = row.insertCell();
    const test = document.createElement('button');
    test.textContent = 'Test'; test.disabled=!mayWrite(port) || (native() && assigned.role!=='hublight');
    test.addEventListener('click', () => testPort(port));
    testCell.append(test);
  }
}

async function testPort(port){
  if(!ready() || !mayWrite(port)) return;
  if(S.ports[port]?.role==='lights'){setLights(!lights.on);return}
  if(S.ports[port]?.role==='hublight'){applyHubColour();return}
  if(!['drive','steer'].includes(S.ports[port]?.role) || native() || !foreground() || !confirm('Direkter Motortest für 0,4 s. Räder frei?')) return;
  const pad=currentGamepad();
  if(!allowed(pad) || !neutral(readInput(pad))) return;
  const ticket=++epoch;
  owner=padKey(pad); calibrating=true; lastFrame=performance.now();
  sendMotor(port,20,{urgent:true});
  await sleep(400);
  if(epoch===ticket) stopEverything('Test beendet');
}

// Content switcher
const TAB_KEY = 'movehub-pad.tab';
const switcherButtons = Array.from(document.querySelectorAll('.switcher button'));
function showTab(name){
  $('wheelsFree').checked=false;
  for(const btn of switcherButtons) btn.setAttribute('aria-selected', String(btn.dataset.panel === name));
  for(const panel of document.querySelectorAll('.panel')) panel.hidden = panel.dataset.panel !== name;
  try{ localStorage.setItem(TAB_KEY, name); }catch(err){ /* private mode */ }
}
for(const btn of switcherButtons){
  btn.addEventListener('click', () => showTab(btn.dataset.panel));
}
showTab((() => { try{ return localStorage.getItem(TAB_KEY); }catch(err){ return null; } })() || 'drive');

// Settings wiring
function bindRange(id, key, suffix, onChange){
  const input = $(id), output = $(id.replace('set','out'));
  input.value = S[key];
  output.textContent = S[key] + (suffix || '');
  input.addEventListener('input', () => {
    S[key] = Number(input.value);
    output.textContent = S[key] + (suffix || '');
    saveSettings();
    if(onChange) onChange();
  });
}
function bindCheck(id, key, onChange){
  const input = $(id);
  input.checked = !!S[key];
  input.addEventListener('change', () => {
    S[key] = input.checked;
    saveSettings();
    if(onChange) onChange();
  });
}

bindRange('setRise','rise',' ms');
bindRange('setLimit','limit','');
bindRange('setDriveDead','driveDead','%');
bindCheck('setDirect','direct',()=>{calibrated=false;refreshUI();renderPorts()});
bindCheck('setKeyboard','keyboard');
document.addEventListener('input',()=>{if(running || calibrating) stopEverything('Einstellung geändert')},true);
document.addEventListener('change',()=>{if(running || calibrating) stopEverything('Einstellung geändert')},true);
document.addEventListener('click',e=>{
  if(e.target.closest('.switcher,#btnClearPorts,#btnKnownLayout,#resetMap') && (running || calibrating)) stopEverything('Ansicht gewechselt');
},true);
bindRange('setMaxPower','maxPower','%');
bindRange('setTurnAssist','turnAssist','%');
bindRange('setSteerTorque','steerTorque','%');
bindRange('setDeadzone','deadzone','%');
bindRange('setExpo','expo','%');
bindRange('setLightBrightness','lightBrightness','%', () => { if(lights.on) setLights(true); });
bindCheck('setSteerHold','steerHold');
bindCheck('setInvertDrive','invertDrive');
bindCheck('setInvertSteer','invertSteer');
bindCheck('setSwapSides','swapSides');
bindCheck('setWithResponse','withResponse');
bindCheck('setAutoReconnect','autoReconnect');
bindCheck('setHexLog','hexLog');

const hubColour = $('setHubColour');
hubColour.value = String(S.hubColour);
hubColour.addEventListener('change', () => { S.hubColour = Number(hubColour.value); saveSettings(); applyHubColour(); });

let connecting=false;
$('btnConnect').addEventListener('click', async()=>{
  if(connecting || hub.connected) return;
  connecting=true;
  try{await connectHub()}finally{connecting=false}
});
$('btnDisconnect').addEventListener('click', disconnectHub);
$('btnStop').addEventListener('click', emergencyStop);
$('btnLights').addEventListener('click', () => { if(hub.connected) setLights(!lights.on); });
$('btnHubInfo').addEventListener('click', () => {
  if(!hub.connected){ log('Zuerst verbinden.', 'bad'); return; }
  tx.send('info-type', frame.hubProperty(0x0b, 0x05), {urgent:true});
  tx.send('info-fw', frame.hubProperty(0x03, 0x05), {urgent:true});
  tx.send('info-bat', frame.hubProperty(0x06, 0x05), {urgent:true});
  log('Hub-Daten angefordert.');
});
$('btnClearLog').addEventListener('click', () => { logEl.textContent = ''; logLines.length = 0; });
$('btnCopyLog').addEventListener('click', async () => {
  try{ await navigator.clipboard.writeText(logLines.join('\n')); log('Protokoll kopiert.'); }
  catch(err){ log('Zwischenablage gesperrt. Text manuell markieren.', 'bad'); }
});
$('btnKnownLayout').addEventListener('click', () => {
  S.ports = structuredClone(KNOWN_LAYOUT);
  saveSettings(); renderPorts(); lastSent.clear();
  log('Standardanschlüsse übernommen.');
});
$('btnClearPorts').addEventListener('click', () => {
  S.ports = {}; saveSettings(); renderPorts(); lastSent.clear();
  log('Zuordnung gelöscht.');
});

const padPick = $('padPick');
padPick.addEventListener('change', () => {
  S.padId = padPick.value;
  padLabelShown = '';
  saveSettings();
  log(S.padId ? 'Auswahl · ' + S.padId : 'Automatische Auswahl.');
});

bindCheck('setShowRaw','showRaw', () => { $('rawInput').hidden = !S.showRaw; });
$('rawInput').hidden = !S.showRaw;

const throttleMode = $('setThrottleMode');
throttleMode.value = S.throttleMode;
throttleMode.addEventListener('change', () => {
  S.throttleMode = throttleMode.value;
  saveSettings();
  describeMapping();
  log(S.throttleMode === 'stick' ? 'Fahrstick aktiv.'
    : S.throttleMode === 'both' ? 'Stick und Trigger aktiv.'
    : 'Trigger aktiv.');
});
bindCheck('setStickInvert','stickInvert');

$('learnDrive').addEventListener('click', () => startLearning('drive','drive stick'));
$('learnThrottle').addEventListener('click', () => startLearning('throttle','throttle'));
$('learnBrake').addEventListener('click', () => startLearning('brake','reverse'));
$('learnSteer').addEventListener('click', () => startLearning('steer','steering'));
$('learnHandbrake').addEventListener('click', () => startLearning('handbrake','brake button'));
$('learnLights').addEventListener('click', () => startLearning('lights','lights button'));
$('learnStop').addEventListener('click', () => startLearning('stop','stop button'));
$('resetMap').addEventListener('click', () => {
  S.map = structuredClone(DEFAULTS.map);
  saveSettings(); describeMapping();
  log('DualSense-Belegung wiederhergestellt.');
});

// Global safety hooks
addEventListener('keydown', event => {
  if(event.code === 'Space'){ event.preventDefault(); emergencyStop(); keys.add('Space'); return; }
  if(event.code === 'KeyL' && hub.connected){ setLights(!lights.on); return; }
  if(S.keyboard && !event.repeat) keys.add(event.code);
});
addEventListener('keyup', event => keys.delete(event.code));

addEventListener('gamepadconnected', event => log('Controller verbunden · ' + event.gamepad.id, 'good'));
addEventListener('gamepaddisconnected', () => { log('Controller getrennt.', 'bad'); if(hub.connected) stopEverything('Controller getrennt'); });
document.addEventListener('visibilitychange', () => { if(document.hidden && hub.connected) stopEverything('Seite verborgen'); });
addEventListener('blur', () => { if(hub.connected) report.add('blur',{hidden:document.hidden,focused:document.hasFocus()}); keys.clear(); if(hub.connected) stopEverything('Fokus verloren'); });
addEventListener('pagehide', () => { if(hub.connected) stopEverything('Seite geschlossen'); });

// Helpers and boot
function clamp(value, low, high){ return value < low ? low : (value > high ? high : value); }
function sleep(ms){ return new Promise(resolve => setTimeout(resolve, ms)); }

if(!navigator.bluetooth){
  log('Web Bluetooth fehlt. Chrome über HTTPS oder localhost verwenden.', 'bad');
}else if(!isSecureContext){
  log('Web Bluetooth benötigt HTTPS oder localhost.', 'bad');
}
describeMapping();
renderPorts();
refreshUI();
updateTxStats();
requestAnimationFrame(loop);
