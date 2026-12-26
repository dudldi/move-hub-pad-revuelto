/** Monotonic timeline. Keep startup and the newest events on long runs. */
export function recorder(capacity=30000, prefix=1500){
  const events=[];
  let next=prefix, dropped=0, start, startedAt, session=0, lastSample=-Infinity;
  let positions=0, lastDisplay=-Infinity;
  const add=(type,data={})=>{
    if(!session) return;
    const event={ms:Math.round(performance.now()-start),session,type,...data};
    if(events.length<capacity) events.push(event);
    else {
      events[next++]=event;
      if(next===capacity) next=prefix;
      dropped++;
    }
    if(type==='position' && data.port===52) positions++;
  };
  return {
    add,
    begin(){
      if(!session){
        start=performance.now();
        startedAt=new Date().toISOString();
      }
      session++;
      add('connection-start');
    },
    configuration(settings){
      const {padId,...options}=settings;
      add('settings',{options:structuredClone(options)});
    },
    sample(pad,input,phase){
      const now=performance.now();
      if(now-lastSample<48) return;
      lastSample=now;
      add('input',{phase,axes:pad?Array.from(pad.axes):null,...input});
    },
    status(active){
      const now=performance.now();
      if(now-lastDisplay<400) return;
      lastDisplay=now;
      return (active?'Aufnahme läuft':'Aufnahme pausiert')+' · '+events.length+
        ' Einträge · '+positions+' Lenkmesswerte'+(dropped?' · ältere Daten gekürzt':'');
    },
    get size(){return events.length},
    snapshot(){
      const ordered=dropped?events.slice(0,prefix).concat(events.slice(next),events.slice(prefix,next)):events.slice();
      return {format:'move-hub-pad-revuelto/1',startedAt,exportedAt:new Date().toISOString(),
        dropped,retainedPrefix:dropped?prefix:0,steeringSamplesTotal:positions,
        units:{ms:'since first connection attempt',position:'motor encoder degrees, not wheel angle',
          target:'native hub units or direct power percent',axes:'raw Gamepad API'},
        events:ordered};
    }
  };
}

export function downloadReport(report){
  const file=new Blob([JSON.stringify(report)],{type:'application/json'});
  const url=URL.createObjectURL(file);
  const a=document.createElement('a');
  a.href=url;
  a.download='Revuelto-Diagnose-'+report.exportedAt.replace(/[:.]/g,'-')+'.json';
  document.body.append(a);
  try{a.click()}finally{
    a.remove();
    setTimeout(()=>URL.revokeObjectURL(url),60000);
  }
}
