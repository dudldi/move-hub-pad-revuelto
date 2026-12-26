import {encoder,position} from './protocol.js';

export function diagnostics(display,log,record){
  const formats=new Set(), values=new Map();
  let state=null, feedback=null, target='–';
  function render(){
    display.textContent=[
      'Hub-Fahrmodus · Status '+(state??'–')+' · Feedback '+(feedback??'–'),
      'Soll · '+target,
      ...[50,51,52].map(p=>p+' '+(p===52?'Lenkung':'Antrieb')+' · '+(values.get(p)??(formats.has(p)?'warte auf Wert':'kein Messwert')))
    ].join('\n');
  }
  render();
  return {
    get state(){return state},
    stateReset(){state=feedback=null; target="–"; render()},
    reset(){formats.clear(); values.clear(); state=feedback=null; target='–'; render()},
    target(v,s){target='Fahrt '+Math.round(v)+' % · Lenkung '+Math.round(s); render()},
    request(ports,send){
      for(const p of [50,51,52]){
        if(ports.get(p)?.type!==(p===52?87:86)) continue;
        send('pos'+p,position(p));
        log('POS angefragt · Port '+p);
      }
    },
    receive(d){
      const p=d[3];
      if(d[2]===69 && p===54 && d.length>=6) state=d[4];
      else if(d[2]===130 && p===54) feedback=d[4];
      else if(d[2]===71 && [50,51,52].includes(p)){
        formats.delete(p); values.delete(p);
        if(d.length===10 && d[4]===2 && d[9]===1) formats.add(p);
      }else if(d[2]===69 && formats.has(p)){
        const value=encoder(d);
        if(value!=null) record('position',{port:p,degrees:value});
        if(value!=null) values.set(p,value+'° · '+new Date().toLocaleTimeString('de-DE'));
      }else return;
      render();
    }
  };
}
