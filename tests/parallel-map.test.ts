import {expect,test} from 'bun:test';
import {parallelMap} from '../scripts/parallel-map';

test('start queued work before a slow sibling finishes and retain input order',async()=>{
  let release!:()=>void,started!:()=>void;
  const first=new Promise<void>(resolve=>{release=resolve;});
  const third=new Promise<void>(resolve=>{started=resolve;});
  const output=parallelMap([0,1,2],2,async index=>{
    if(index===0)await first;
    if(index===2)started();
    return index;
  });
  await third;release();expect(await output).toEqual([0,1,2]);
});
