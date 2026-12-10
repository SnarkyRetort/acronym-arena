// Regression tests for concurrency-safe challenge creation.
// These run against a real, disposable local redis-server (started and stopped
// by this file) so WATCH/MULTI/EXEC conflicts behave exactly as in production.
// If redis-server is not installed, the suite is skipped rather than failed.
import test,{after,before} from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import {spawn,spawnSync,type ChildProcess} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {advance,boardById,chooseBlitzPlay,comment,createGame,enter,finish,settleEntryCredits,start,startAttempt,tally,vote,type Game} from '../src/shared/arena.ts';
import {mergeVotes} from '../src/shared/vote-store.ts';
import {optimisticRetry} from '../src/shared/optimistic-retry.ts';
import {createChallenge,LostCreationRace,type CreateDeps,type CreateStore,type CreateTx,type PostRequest} from '../src/shared/challenge-create.ts';

// ---------------------------------------------------------------- minimal RESP client
type Reply=string|number|null|Reply[]|Error;
class Conn{
 private sock:net.Socket;private buf=Buffer.alloc(0);private waiting:((r:Reply)=>void)[]=[];
 constructor(port:number){this.sock=net.createConnection({port,host:'127.0.0.1'});this.sock.on('data',d=>{this.buf=Buffer.concat([this.buf,d]);this.drain();});this.sock.on('error',()=>{});}
 ready(){return new Promise<void>((res,rej)=>{this.sock.once('connect',()=>res());this.sock.once('error',rej);});}
 private parse(pos:number):[Reply,number]|undefined{
  const nl=this.buf.indexOf('\r\n',pos);if(nl<0)return undefined;
  const type=String.fromCharCode(this.buf[pos]!),line=this.buf.toString('utf8',pos+1,nl);
  if(type==='+')return [line,nl+2];
  if(type==='-')return [new Error(line),nl+2];
  if(type===':')return [Number(line),nl+2];
  if(type==='$'){const n=Number(line);if(n<0)return [null,nl+2];if(this.buf.length<nl+2+n+2)return undefined;return [this.buf.toString('utf8',nl+2,nl+2+n),nl+2+n+2];}
  if(type==='*'){const n=Number(line);if(n<0)return [null,nl+2];const out:Reply[]=[];let p=nl+2;for(let i=0;i<n;i++){const r=this.parse(p);if(!r)return undefined;out.push(r[0]);p=r[1];}return [out,p];}
  throw Error('Bad RESP '+type);
 }
 private drain(){for(;;){const r=this.parse(0);if(!r)return;this.buf=this.buf.subarray(r[1]);this.waiting.shift()!(r[0]);}}
 cmd(...args:string[]):Promise<Reply>{
  return new Promise((res,rej)=>{
   this.waiting.push(r=>r instanceof Error?rej(r):res(r));
   this.sock.write('*'+args.length+'\r\n'+args.map(a=>'$'+Buffer.byteLength(a)+'\r\n'+a+'\r\n').join(''));
  });
 }
 close(){this.sock.destroy();}
}
type Store=Omit<CreateStore,'watch'>&{
 hGetAll(key:string):Promise<Record<string,string>>;
 set(key:string,v:string):Promise<unknown>;
 del(...k:string[]):Promise<unknown>;
 incrBy(key:string,n:number):Promise<number>;
 watch(...keys:string[]):Promise<CreateTx&{hSet(key:string,f:Record<string,string>):Promise<unknown>}>;
};
let server:ChildProcess|undefined,port=0;const conns:Conn[]=[];let main:Conn;let idle:Conn[]=[];
const hasRedis=spawnSync('redis-server',['--version']).status===0;
const connect=async()=>{const c=new Conn(port);await c.ready();conns.push(c);return c;};
const store:Store={
 get:async k=>(await main.cmd('GET',k)) as string|null,
 set:(k,v)=>main.cmd('SET',k,v),
 del:(...k)=>main.cmd('DEL',...k),
 hGetAll:async k=>{const r=(await main.cmd('HGETALL',k)) as string[];const o:Record<string,string>={};for(let i=0;i<r.length;i+=2)o[r[i]!]=r[i+1]!;return o;},
 incrBy:async(k,n)=>(await main.cmd('INCRBY',k,String(n))) as number,
 // WATCH is connection-scoped: every transaction gets its own connection.
 watch:async(...keys)=>{
  const c=idle.pop()??await connect();let closed=false;
  const release=()=>{if(!closed){closed=true;idle.push(c);}};
  await c.cmd('WATCH',...keys);
  return {
   multi:()=>c.cmd('MULTI'),
   set:(k:string,v:string)=>c.cmd('SET',k,v),
   del:(...k:string[])=>c.cmd('DEL',...k),
   hSet:(k:string,f:Record<string,string>)=>c.cmd('HSET',k,...Object.entries(f).flat()),
   exec:async()=>{const r=await c.cmd('EXEC');release();return r;},
   unwatch:async()=>{if(closed)return;await c.cmd('UNWATCH');release();}
  };
 }
};

before(async()=>{
 if(!hasRedis)return;
 port=20000+Math.floor(Math.random()*20000);
 server=spawn('redis-server',['--port',String(port),'--bind','127.0.0.1','--save','','--appendonly','no'],{stdio:'ignore'});
 for(let i=0;i<100;i++){try{main=await connect();if(await main.cmd('PING')==='PONG')return;}catch{await new Promise(r=>setTimeout(r,50));}}
 throw Error('local redis-server did not start');
});
after(()=>{for(const c of conns)c.close();server?.kill();});

// ---------------------------------------------------------------- server protocol mirrors
// Same key layout and merge logic as src/server/index.ts, under a per-test prefix.
const keysFor=(prefix:string)=>({
 game:prefix+'game',lock:prefix+'create-lock',recent:prefix+'create-recent',
 entries:(id:number)=>prefix+'entries:'+id,votes:(id:number)=>prefix+'votes:'+id,access:(id:number)=>prefix+'access:'+id,
 entryUser:(id:number,u:string)=>prefix+'entry:'+id+':'+u,accessUser:(id:number,u:string)=>prefix+'access:'+id+':'+u,seq:(id:number)=>prefix+'entry-sequence:'+id
});
type Keys=ReturnType<typeof keysFor>;
const mergeShards=(k:Keys)=>async(g:Game)=>{
 await Promise.all(g.boards.map(async b=>{
  const [entries,ballots,access]=await Promise.all([store.hGetAll(k.entries(b.id)),store.hGetAll(k.votes(b.id)),store.hGetAll(k.access(b.id))]);
  const byUser=new Map(b.entries.map(e=>[e.user,e]));
  for(const [user,raw] of Object.entries(entries))byUser.set(user,JSON.parse(raw));
  b.entries=[...byUser.values()].sort((x,y)=>x.id-y.id);
  b.votes=mergeVotes(b.votes,ballots);
  for(const [user,raw] of Object.entries(access)){const s=JSON.parse(raw);if(s.attempt!==undefined){b.attempts??={};b.attempts[user]=s.attempt;}if(s.voteOnly){b.voteOnly??={};b.voteOnly[user]=true;}if(s.playBlitz){b.playBlitz??={};b.playBlitz[user]=true;}}
 }));
 return g;
};
const liveShardKeys=(k:Keys)=>(g:Game)=>g.boards.filter(b=>b.phase==='open'||b.phase==='voting'||b.phase==='choice').flatMap(b=>[k.entries(b.id),k.votes(b.id),k.access(b.id)]);
const readMerged=async(k:Keys)=>mergeShards(k)(JSON.parse((await store.get(k.game))!) as Game);

type FakeReddit={posts:(PostRequest&{id?:string})[];ids:string[];removed:string[];fail?:(p:PostRequest,n:number)=>boolean;during?:(p:PostRequest)=>Promise<void>};
const fakeReddit=():FakeReddit=>({posts:[],ids:[],removed:[]});
const depsFor=(k:Keys,reddit:FakeReddit,extra:Partial<CreateDeps>={}):CreateDeps=>({
 store,keys:{game:k.game,lock:k.lock,recent:k.recent},mergeShards:mergeShards(k),shardKeys:liveShardKeys(k),
 submitPost:async p=>{
  const n=reddit.posts.length,record:PostRequest&{id?:string}={...p};reddit.posts.push(record);
  await new Promise(r=>setTimeout(r,2+Math.floor(Math.random()*25))); // real network-ish delay
  await reddit.during?.(p);
  if(reddit.fail?.(p,n))throw Error('503 Service Unavailable');
  const id='t3_'+randomUUID().slice(0,8);record.id=id;reddit.ids.push(id);return {id};
 },
 removePost:async id=>{reddit.removed.push(id);},
 ...extra
});
const setup=async(seed:(g:Game)=>void=()=>{})=>{
 const k=keysFor('acro:test:'+randomUUID()+':');
 const g=createGame('mod');g.hosts.push('mod2');seed(g);
 await store.set(k.game,JSON.stringify(g));
 return k;
};
/** Mirrors the server's playerAction (play/entry/vote): per-player shards, game key watched. */
const playerAction=(k:Keys,id:number,user:string,op:'play'|'entry'|'vote',arg='')=>optimisticRetry(
 ()=>store.watch(k.game,k.accessUser(id,user),k.entryUser(id,user)),
 async tx=>{
  const g=await mergeShards(k)(JSON.parse((await store.get(k.game))!) as Game),b=boardById(g,id);
  let access,entry,ballot;
  if(op==='play'){if(b.kind==='blitz')chooseBlitzPlay(b,user);else startAttempt(b,user);access=JSON.stringify({attempt:b.attempts?.[user],playBlitz:b.playBlitz?.[user]});}
  else if(op==='entry'){const r=enter(b,user,arg);if(r.isNew)r.entry.id=1_000_000_000+await store.incrBy(k.seq(id),1);entry=JSON.stringify(r.entry);}
  else{vote(b,user,Number(arg));ballot=JSON.stringify(b.votes.find(v=>v.user===user));}
  await tx.multi();
  if(access){await tx.set(k.accessUser(id,user),access);await tx.hSet(k.access(id),{[user]:access});}
  if(entry){await tx.set(k.entryUser(id,user),entry);await tx.hSet(k.entries(id),{[user]:entry});}
  if(ballot)await tx.hSet(k.votes(id),{[user]:ballot});
  return (await tx.exec())===null?{ok:false as const}:{ok:true as const,value:undefined};
 },tx=>tx.unwatch());
/** Mirrors the server's atomicAction for game-record writes (comment, host_add, finish). */
const gameAction=(k:Keys,mutate:(g:Game)=>void)=>optimisticRetry(
 async()=>store.watch(k.game,...liveShardKeys(k)(JSON.parse((await store.get(k.game))!) as Game)),
 async tx=>{
  const g=await mergeShards(k)(JSON.parse((await store.get(k.game))!) as Game);
  advance(g);settleEntryCredits(g);mutate(g);settleEntryCredits(g);
  await tx.multi();await tx.set(k.game,JSON.stringify(g));
  return (await tx.exec())===null?{ok:false as const}:{ok:true as const,value:undefined};
 },tx=>tx.unwatch());
const assertHealthy=async(k:Keys,reddit:FakeReddit)=>{
 const g=JSON.parse((await store.get(k.game))!) as Game;
 const ids=g.boards.map(b=>b.id);
 assert.equal(new Set(ids).size,ids.length,'challenge numbers are unique');
 assert.deepEqual(ids,[...ids].sort((a,b)=>a-b),'challenge numbers are ordered');
 assert.equal(g.nextId,Math.max(0,...ids)+1,'next number follows the last challenge');
 const withPosts=g.boards.filter(b=>b.postId);
 assert.equal(new Set(withPosts.map(b=>b.postId)).size,withPosts.length,'each Reddit post maps to one challenge');
 // Boards seeded before the test have hand-made post IDs; only judge posts this test created.
 const live=reddit.ids.filter(id=>!reddit.removed.includes(id));
 const createdHere=withPosts.filter(b=>reddit.ids.includes(b.postId!));
 assert.deepEqual([...live].sort(),createdHere.map(b=>b.postId!).sort(),'no orphan Reddit posts');
 for(const b of createdHere){const p=reddit.posts.find(p=>p.id===b.postId)!;assert.match(p.title,new RegExp('#'+b.id+' · '),'post title number matches its challenge');}
 assert.equal(await store.get(k.lock),null,'creation lock released');
 return g;
};
const skip=hasRedis?undefined:'redis-server not installed';

// ---------------------------------------------------------------- tests
test('simultaneous creation across Start, Generate and auto refill never loses challenges or reuses numbers',{skip},async()=>{
 const k=await setup(g=>{g.auto={enabled:true,target:10,letters:'weighted',durationHours:24};const b=start(g,'Seed board','free',Date.now(),'ABC',1,'mod');b.postId='t3_seed';});
 const reddit=fakeReddit(),deps=depsFor(k,reddit);
 const results=await Promise.allSettled([
  ...Array.from({length:4},(_,i)=>createChallenge(deps,{by:'mod',theme:'Host theme '+i})),
  ...Array.from({length:3},()=>createChallenge(deps,{by:'mod',auto:'refill'})),
  createChallenge(deps,{by:'mod2',auto:'create'}),
  createChallenge(deps,{by:'alice',theme:'Player theme'}),
  // Unrelated game writes racing the creations must all survive.
  ...Array.from({length:15},(_,i)=>gameAction(k,g=>comment(boardById(g,1),'chatter'+i,'Comment '+i))),
  gameAction(k,g=>{g.hosts.push('newhost');})
 ]);
 const failed=results.filter(r=>r.status==='rejected');
 assert.deepEqual(failed.map(r=>(r as PromiseRejectedResult).reason?.message),[],'every request succeeded');
 const g=await assertHealthy(k,reddit);
 assert.equal(g.boards.length,10,'seed + 9 new challenges');
 assert.deepEqual(g.boards.map(b=>b.id),[1,2,3,4,5,6,7,8,9,10]);
 assert.equal(boardById(g,1).discussion.length,15,'no comment was overwritten');
 assert.ok(g.hosts.includes('newhost'),'host change was not overwritten');
 assert.equal(g.boards.filter(b=>b.autoGenerated).length,4);
 assert.equal(reddit.posts.length,9,'exactly one Reddit post per challenge');
});

test('auto refill stops at the target even when many refills race',{skip},async()=>{
 const k=await setup(g=>{g.auto={enabled:true,target:3,letters:'uniform',durationHours:4};});
 const reddit=fakeReddit(),deps=depsFor(k,reddit);
 const results=await Promise.all(Array.from({length:8},()=>createChallenge(deps,{by:'scheduler',auto:'refill'})));
 assert.equal(results.filter(r=>r.status==='created').length,3);
 assert.equal(results.filter(r=>r.status==='skipped').length,5);
 const g=await assertHealthy(k,reddit);
 assert.equal(g.boards.length,3);
 assert.ok(g.boards.every(b=>b.durationHours===4&&b.host==='acro-arena'&&b.letters.length>=3&&b.letters.length<=5));
});

test('duplicate Start submissions publish one challenge and return it to every click',{skip},async()=>{
 const k=await setup();
 const reddit=fakeReddit(),deps=depsFor(k,reddit);
 const results=await Promise.all(Array.from({length:6},()=>createChallenge(deps,{by:'mod',theme:'  Terrible   pet names ',kind:'blitz',letterCount:5,blitzVoteSeconds:90})));
 assert.equal(results.filter(r=>r.status==='created').length,1);
 assert.equal(results.filter(r=>r.status==='duplicate').length,5);
 assert.equal(new Set(results.map(r=>'board' in r?r.board.id:0)).size,1,'all clicks see the same challenge');
 const g=await assertHealthy(k,reddit);
 assert.equal(g.boards.length,1);
 assert.equal(reddit.posts.length,1);
 assert.equal(g.boards[0]!.kind,'blitz');assert.equal(g.boards[0]!.letters.length,5);assert.equal(g.boards[0]!.blitzVoteSeconds,90);
 // A different theme from the same host is a real second challenge.
 const second=await createChallenge(deps,{by:'mod',theme:'Different theme'});
 assert.equal(second.status,'created');
});

test('a player with one slot racing two different themes gets exactly one challenge',{skip},async()=>{
 const k=await setup();
 const reddit=fakeReddit(),deps=depsFor(k,reddit);
 const results=await Promise.allSettled([createChallenge(deps,{by:'alice',theme:'First idea'}),createChallenge(deps,{by:'alice',theme:'Second idea'})]);
 assert.equal(results.filter(r=>r.status==='fulfilled').length,1);
 const rejected=results.find(r=>r.status==='rejected') as PromiseRejectedResult;
 assert.match(rejected.reason.message,/occupied/);
 const g=await assertHealthy(k,reddit);
 assert.equal(g.boards.length,1);assert.equal(reddit.posts.length,1);
});

test('Winner’s Choice double-click publishes once, consumes the reward and closes the won round',{skip},async()=>{
 const k=await setup(g=>{
  const b=start(g,'Won round','free',Date.now()-1000,'ABC',1,'mod');b.postId='t3_won';
  enter(b,'alice','Ants Bake Cookies');enter(b,'bob','All Boats Crash');vote(b,'alice',2);finish(g,b);
 });
 const before=JSON.parse((await store.get(k.game))!) as Game;
 assert.equal(before.winnerTokens?.bob,true);
 const reddit=fakeReddit(),deps=depsFor(k,reddit);
 const results=await Promise.allSettled([
  createChallenge(deps,{by:'bob',kind:'winner',theme:'Victory lap',winnerOfBoard:1}),
  createChallenge(deps,{by:'bob',kind:'winner',theme:'Another idea',winnerOfBoard:1}),
  createChallenge(deps,{by:'bob',kind:'winner',theme:'Third idea',winnerOfBoard:1})
 ]);
 assert.equal(results.filter(r=>r.status==='fulfilled').length,1);
 for(const r of results.filter(r=>r.status==='rejected'))assert.match((r as PromiseRejectedResult).reason.message,/Winner/);
 const g=await assertHealthy(k,reddit);
 assert.equal(reddit.posts.length,1);
 assert.equal(g.winnerTokens?.bob,false,'reward consumed');
 assert.equal(boardById(g,1).phase,'done','won round closed');
 assert.equal(boardById(g,2).kind,'winner');
 assert.equal(g.scores.bob,before.scores.bob,'scores untouched');
});

test('concurrent voting and entries during creation are all kept and counted at settlement',{skip},async()=>{
 const k=await setup(g=>{const b=start(g,'Busy round','free',Date.now(),'ABC',1,'mod','regular',false,24,1,3,60,true);b.postId='t3_busy';});
 const players=Array.from({length:12},(_,i)=>'p'+i),voters=Array.from({length:40},(_,i)=>'v'+i);
 for(const p of players){await playerAction(k,1,p,'play');}
 await Promise.all(players.map(p=>playerAction(k,1,p,'entry','Ants Bake Cookies')));
 const entries=(await readMerged(k)).boards[0]!.entries;
 assert.equal(entries.length,12);
 const reddit=fakeReddit(),deps=depsFor(k,reddit);
 // Just Vote voters, racing five challenge creations.
 const access=(u:string)=>JSON.stringify({voteOnly:true});
 for(const v of voters){await store.set(k.accessUser(1,v),access(v));await main.cmd('HSET',k.access(1),v,access(v));}
 const target=entries[0]!.id;
 const results=await Promise.allSettled([
  ...voters.map(v=>playerAction(k,1,v,'vote',String(target))),
  ...Array.from({length:5},(_,i)=>createChallenge(deps,{by:'mod',theme:'During voting '+i}))
 ]);
 assert.deepEqual(results.filter(r=>r.status==='rejected').map(r=>(r as PromiseRejectedResult).reason?.message),[]);
 await assertHealthy(k,reddit);
 assert.equal(Object.keys(await store.hGetAll(k.votes(1))).length,40,'every ballot stored');
 await gameAction(k,g=>{finish(g,boardById(g,1));});
 const g=await readMerged(k),b=boardById(g,1);
 assert.equal(tally(b).find(r=>r.entry.id===target)?.votes,40,'every ballot counted');
 assert.equal(b.winner,entries[0]!.user);
 const stored=JSON.parse((await store.get(k.game))!) as Game;
 assert.equal(stored.scores[entries[0]!.user],40+25+1,'votes + win bonus + entry credit');
 assert.equal(stored.boards.length,6);
});

test('failed Reddit post creation writes nothing, uses no number and releases the lock',{skip},async()=>{
 const k=await setup(g=>{g.scores.alice=7;});
 const before=await store.get(k.game);
 const reddit=fakeReddit();reddit.fail=()=>true;
 await assert.rejects(createChallenge(depsFor(k,reddit),{by:'mod',theme:'Doomed'}),/Reddit could not publish this challenge: 503/);
 assert.equal(await store.get(k.game),before,'game record untouched');
 assert.equal(await store.get(k.lock),null,'lock released');
 reddit.fail=undefined;
 const ok=await createChallenge(depsFor(k,reddit),{by:'mod',theme:'Works now',waitMs:0});
 assert.equal(ok.status,'created');
 assert.equal('board' in ok&&ok.board.id,1,'failed attempt did not consume challenge #1');
 // Retrying the same theme after a failure is not treated as a duplicate.
 const reddit2=fakeReddit();reddit2.fail=()=>true;
 await assert.rejects(createChallenge(depsFor(k,reddit2),{by:'mod',theme:'Retry me'}));
 assert.equal((await createChallenge(depsFor(k,fakeReddit()),{by:'mod',theme:'Retry me'})).status,'created');
});

test('intermittent Reddit failures under load leave no gaps, orphans or phantom challenges',{skip},async()=>{
 const k=await setup();
 const reddit=fakeReddit();reddit.fail=(_p,n)=>n%3===1;
 const deps=depsFor(k,reddit);
 const results=await Promise.allSettled(Array.from({length:9},(_,i)=>createChallenge(deps,{by:'mod',theme:'Load '+i})));
 const ok=results.filter(r=>r.status==='fulfilled').length,bad=results.filter(r=>r.status==='rejected').length;
 assert.equal(ok+bad,9);assert.ok(bad>=1);
 const g=await assertHealthy(k,reddit);
 assert.equal(g.boards.length,ok);
 assert.deepEqual(g.boards.map(b=>b.id),Array.from({length:ok},(_,i)=>i+1),'contiguous numbers');
});

test('a post whose board cannot be saved is removed instead of left orphaned',{skip},async()=>{
 const k=await setup();
 const reddit=fakeReddit();
 // Simulate another writer claiming the number while the post is being created
 // (for example after the lock expired on a very slow Reddit call).
 reddit.during=async()=>{const g=JSON.parse((await store.get(k.game))!) as Game;start(g,'Sneaky','free',Date.now(),'XYZ',1,'mod2');await store.set(k.game,JSON.stringify(g));};
 await assert.rejects(createChallenge(depsFor(k,reddit),{by:'mod',theme:'Slow post'}),(e:unknown)=>e instanceof LostCreationRace);
 assert.equal(reddit.removed.length,1);
 assert.equal(reddit.removed[0],reddit.ids[0]);
 const g=JSON.parse((await store.get(k.game))!) as Game;
 assert.ok(!g.boards.some(b=>b.postId===reddit.ids[0]),'no board points at the removed post');
 assert.equal(await store.get(k.lock),null);
});

test('a stale lock from a crashed request expires; a live lock reports busy',{skip},async()=>{
 const k=await setup();
 await store.set(k.lock,JSON.stringify({token:'crashed',expires:Date.now()-1}));
 assert.equal((await createChallenge(depsFor(k,fakeReddit()),{by:'mod',theme:'After crash',waitMs:0})).status,'created');
 await store.set(k.lock,JSON.stringify({token:'busy',expires:Date.now()+60_000}));
 assert.equal((await createChallenge(depsFor(k,fakeReddit()),{by:'mod',theme:'Blocked',waitMs:0})).status,'busy');
 assert.equal(JSON.parse((await store.get(k.lock))!).token,'busy','another request’s lock is never deleted');
});

test('existing games keep scores, history, hosts and sharded player data when a challenge is created',{skip},async()=>{
 const k=await setup(g=>{
  const old=start(g,'Legacy round','free',1000,'ABC',1,'mod');old.postId='t3_old';
  enter(old,'alice','Ants Bake Cookies',1100);enter(old,'bob','All Boats Crash',1200);vote(old,'carol',1,undefined,1300);
  finish(g,old,2000);
  const live=start(g,'Live round','ok',Date.now(),'DEF',2,'mod','regular',false,24,1,3,60,true);live.postId='t3_live';
  g.scores.legacyonly=42;g.ledger.push('manual:bonus');g.themes.push('Custom player theme');
 });
 await playerAction(k,2,'dana','play');await playerAction(k,2,'dana','entry','Dogs Eat Fries');
 await playerAction(k,2,'erin','play');await playerAction(k,2,'erin','entry','Dragons Escape Forever');
 // Every server write applies due timed transitions (the legacy round's Winner's
 // Choice window has long expired), so compare against that same up-to-date view.
 const before=await readMerged(k);advance(before);settleEntryCredits(before);
 const created=await createChallenge(depsFor(k,fakeReddit()),{by:'mod',theme:'Brand new'});
 assert.equal(created.status,'created');
 const afterGame=await readMerged(k);
 assert.deepEqual(afterGame.scores,before.scores);
 assert.deepEqual(afterGame.ledger,before.ledger);
 assert.deepEqual(afterGame.hosts,before.hosts);
 assert.deepEqual(afterGame.themes,before.themes);
 assert.deepEqual(afterGame.boards.slice(0,2),before.boards,'existing rounds unchanged, including sharded entries');
 assert.equal(afterGame.boards[2]!.id,3);assert.equal(afterGame.boards[2]!.theme,'Brand new');
 assert.equal(Object.keys(await store.hGetAll(k.entries(2))).length,2,'player shards still in place');
});
