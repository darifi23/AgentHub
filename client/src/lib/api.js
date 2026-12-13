export async function api(path, options={}){
  const res=await fetch(path,{credentials:'include',headers:{'Content-Type':'application/json'},...options,
    body:options.body?JSON.stringify(options.body):undefined});
  const data=await res.json().catch(()=>({}));
  if(!res.ok){
    const err=new Error(data.error?.message||`Request failed (${res.status})`);
    err.code=data.error?.code; err.status=res.status; err.details=data.error?.details;
    throw err;
  }
  return data;
}

// POST and consume a Server-Sent Events response (gateway streaming).
// onEvent(eventName, payload) is called for meta/delta/done/error frames.
export async function apiStream(path, body, onEvent){
  const res=await fetch(path,{method:'POST',credentials:'include',
    headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
  if(!res.ok){
    const data=await res.json().catch(()=>({}));
    const err=new Error(data.error?.message||`Request failed (${res.status})`);
    err.code=data.error?.code; err.status=res.status; err.details=data.error?.details;
    throw err;
  }
  const reader=res.body.getReader();
  const decoder=new TextDecoder();
  let buffer='';
  const handleFrame=raw=>{
    let event='message'; const dataLines=[];
    for(const line of raw.split(/\r?\n/)){
      if(line.startsWith('event:')) event=line.slice(6).trim();
      else if(line.startsWith('data:')) dataLines.push(line.slice(5).trim());
    }
    if(!dataLines.length) return;
    let payload={}; try{ payload=JSON.parse(dataLines.join('\n')); }catch{ return; }
    onEvent(event,payload);
  };
  for(;;){
    const {done,value}=await reader.read();
    if(done) break;
    buffer+=decoder.decode(value,{stream:true});
    let idx;
    while((idx=buffer.search(/\r?\n\r?\n/))!==-1){
      const raw=buffer.slice(0,idx);
      buffer=buffer.slice(idx+buffer.match(/\r?\n\r?\n/)[0].length);
      handleFrame(raw);
    }
  }
  if(buffer.trim()) handleFrame(buffer);
}
