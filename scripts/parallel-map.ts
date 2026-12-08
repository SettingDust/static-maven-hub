// Keep input order even when a later request finishes first.
export async function parallelMap<T,R>(items:readonly T[], limit:number, work:(item:T)=>Promise<R>):Promise<R[]>{
  const results=new Array<R>(items.length);
  let cursor=0, stopped=false;
  async function worker(){
    while(!stopped && cursor<items.length){
      const index=cursor++;
      try { results[index]=await work(items[index]); }
      catch(error){ stopped=true;throw error; }
    }
  }
  const workers=Array.from({length:Math.min(limit,items.length)},worker);
  for(const result of await Promise.allSettled(workers)){
    if(result.status==='rejected')throw result.reason;
  }
  return results;
}
