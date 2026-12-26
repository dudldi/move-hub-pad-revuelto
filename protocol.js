// Quellen und Grenzen siehe PROTOKOLL.md
export const subscribe = Uint8Array.of(10,0,65,54,0,1,0,0,0,1);
export const query = Uint8Array.of(5,0,33,54,0);
const output = (...args) => Uint8Array.of(7+args.length,0,129,54,17,81,0,...args);
export const halt = output(0,0,0), start = output(1), arm = output(4,1);

export function command(speed, steering, flags){
  if(![speed,steering,flags].every(Number.isFinite) || Math.abs(speed)>100 ||
     Math.abs(steering)>70 || ![0,1,4,5,8,16].includes(flags) ||
     (flags>=8 && (speed || steering))) throw Error('Ungültiger Fahrbefehl');
  return output(3,0,Math.round(speed),Math.round(steering),flags,0);
}

export function position(port){
  if(![50,51,52].includes(port)) throw Error('Kein Motor');
  return Uint8Array.of(10,0,65,port,2,5,0,0,0,1);
}

export function encoder(data){
  const view = new DataView(data.buffer,data.byteOffset,data.length);
  if(data.length===8) return view.getInt32(4,true);
  if(data.length===6) return view.getInt16(4,true);
  return null;
}

export function ramp(previous,target,elapsed,duration){
  if(previous*target<0) return 0;
  const step = Math.min(60,elapsed)/duration;
  return Math.sign(target)*Math.min(Math.abs(target),Math.abs(previous)+step);
}

export function validPad(pad,settings){
  if(!pad?.connected || !pad.axes.every(x=>Number.isFinite(x) && Math.abs(x)<=1) ||
    !pad.buttons.every(b=>{
      const x=typeof b==='number'?b:b?.value;
      return Number.isFinite(x) && x>=0 && x<=1;
    })) return false;
  const names=['steer','stop','lights','handbrake'];
  if(settings.throttleMode!=='stick') names.push('throttle','brake');
  if(settings.throttleMode!=='triggers') names.push('drive');
  return names.every(name=>{
    const b=settings.map[name];
    return b && ['axis','button'].includes(b.kind) &&
      (b.kind==='axis'?pad.axes:pad.buttons)[b.index] != null;
  });
}
