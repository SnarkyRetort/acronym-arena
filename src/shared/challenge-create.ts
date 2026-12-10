/** Concurrency-safe challenge creation shared by every creation path:
 * host Start, Winner's Choice, Fill Now, Generate and the scheduler refill.
 *
 * Why this exists: creating a challenge needs a Reddit post, and a Reddit call
 * must never sit inside a WATCH/MULTI retry loop. The old flow read the whole
 * game, waited for Reddit, then overwrote the whole game, so anything saved
 * during that wait (comments, endorsements, finishes, another new challenge)
 * was lost, and two creators could both claim the same challenge number.
 *
 * The flow now is:
 *  1. Take a short creation lock so only one challenge is published at a time.
 *  2. Plan the challenge (number, slot, letters) against fresh, merged state.
 *  3. Create the Reddit post outside any transaction.
 *  4. Commit the board with the same optimistic WATCH protocol as other game
 *     writes: re-read fresh state, merge player shards, re-validate, and save.
 *     A conflicting write makes the commit retry instead of being overwritten.
 *  5. Release the lock (only if this request still owns it).
 *
 * If Reddit fails, nothing is written and no challenge number is used. If the
 * post succeeds but the commit cannot be applied, the orphan post is removed.
 */
import {advance,autoDeficit,autoSettings,availableSlots,boardById,liveCount,randomAutoLetterCount,randomAutoTheme,randomLetters,settleEntryCredits,start,
 type AiMode,type BlitzVoteSeconds,type Board,type ChallengeKind,type ChoiceHours,type DurationHours,type Game,type LetterCount} from './arena.ts';
import {optimisticRetry} from './optimistic-retry.ts';

export type CreateTx={
 multi():Promise<unknown>;
 set(key:string,value:string):Promise<unknown>;
 del(...keys:string[]):Promise<unknown>;
 exec():Promise<unknown>;
 unwatch():Promise<unknown>;
};
export type CreateStore={
 get(key:string):Promise<string|null|undefined>;
 watch(...keys:string[]):Promise<CreateTx>;
};
export type PostRequest={title:string;theme:string;nsfw:boolean;automated:boolean};
export type CreateDeps={
 store:CreateStore;
 keys:{game:string;lock:string;recent:string};
 /** Merge per-player entry/vote/access shards into a parsed game (same as reads). */
 mergeShards:(g:Game)=>Promise<Game>;
 /** Shard keys for every live board; watched while committing, like settlement. */
 shardKeys:(g:Game)=>string[];
 submitPost:(p:PostRequest)=>Promise<{id:string}>;
 /** Best-effort cleanup if a post was created but its board could not be saved. */
 removePost?:(postId:string)=>Promise<void>;
 now?:()=>number;
 lockTtlMs?:number;
 log?:(message:string,error?:unknown)=>void;
};
export type CreateRequest={
 by:string;
 kind?:ChallengeKind;
 theme?:string;
 mode?:AiMode;
 nsfw?:boolean;
 durationHours?:DurationHours;
 choiceWindowHours?:ChoiceHours;
 letterCount?:LetterCount;
 blitzVoteSeconds?:BlitzVoteSeconds;
 /** 'refill' tops up to the auto target (skips when full); 'create' is Generate. */
 auto?:'refill'|'create';
 /** Winner's Choice: the board the player won. It is closed when the new board commits. */
 winnerOfBoard?:number;
 /** How long to wait for another creation to finish. 0 = do not wait. */
 waitMs?:number;
};
export type CreateResult=
 |{status:'created';board:Board;postId:string}
 |{status:'duplicate';board:Board;postId:string}
 |{status:'skipped';reason:string}
 |{status:'busy'};

export const AUTO_HOST='acro-arena';
export const DUPLICATE_WINDOW_MS=60_000;
const RECENT_LIMIT=50;
const DEFAULT_LOCK_TTL_MS=60_000;

type Lock={token:string;expires:number};
type Recent={user:string;kind:ChallengeKind;theme:string;at:number;boardId:number;postId:string};
type Plan={id:number;now:number;by:string;kind:ChallengeKind;theme:string;mode:AiMode;nsfw:boolean;durationHours:DurationHours;choiceWindowHours:ChoiceHours;letterCount:LetterCount;blitzVoteSeconds:BlitzVoteSeconds;letters:string;slot:number;automated:boolean;winnerOfBoard?:number};

export class LostCreationRace extends Error{}

const sleep=(ms:number)=>new Promise<void>(resolve=>setTimeout(resolve,ms));
const token=()=>Math.random().toString(36).slice(2)+Date.now().toString(36);
const normTheme=(t:string)=>t.trim().replace(/\s+/g,' ').toLowerCase();
const parseLock=(raw:string|null|undefined):Lock|undefined=>{
 if(!raw)return undefined;
 try{const v=JSON.parse(raw) as Lock;return typeof v?.token==='string'&&Number.isFinite(v.expires)?v:undefined;}catch{return undefined;}
};
const parseRecent=(raw:string|null|undefined,now:number):Recent[]=>{
 if(!raw)return [];
 try{const v=JSON.parse(raw) as Recent[];return Array.isArray(v)?v.filter(r=>now-r.at<DUPLICATE_WINDOW_MS):[];}catch{return [];}
};
const readGameRaw=async(deps:CreateDeps)=>{
 const raw=await deps.store.get(deps.keys.game);
 if(!raw)throw Error('Create Acro Arena Headquarters from the subreddit menu first.');
 return raw;
};
/** Parse, merge shards and apply due timed transitions, exactly as gameplay commits do. */
const freshState=async(deps:CreateDeps,raw:string,now:number)=>{
 const g=JSON.parse(raw) as Game;
 await deps.mergeShards(g);
 advance(g,now);
 settleEntryCredits(g);
 return g;
};
export const challengeTitle=(id:number,theme:string,kind:ChallengeKind,nsfw:boolean)=>
 (nsfw?'🔞 ':'')+(kind==='blitz'?'⚡ Blitz':'🎙️ Acro Arena')+' #'+id+' · '+theme.slice(0,75);

const checkWinnerReward=(g:Game,boardId:number,user:string,now:number)=>{
 const b=boardById(g,boardId);
 if(b.winner!==user||!g.winnerTokens?.[user]||(g.winnerExpires?.[user]!==undefined&&now>=g.winnerExpires[user]))
  throw Error('Winner’s Choice reward is missing or expired.');
};

// ---------------------------------------------------------------- lock
export const acquireCreateLock=async(deps:CreateDeps,owner:string,waitMs:number):Promise<boolean>=>{
 const now=deps.now??Date.now,ttl=deps.lockTtlMs??DEFAULT_LOCK_TTL_MS,until=now()+waitMs;
 for(let attempt=0;;attempt++){
  const tx=await deps.store.watch(deps.keys.lock);
  let closed=false;
  try{
   const held=parseLock(await deps.store.get(deps.keys.lock));
   // A crashed request cannot block creation forever: stale locks expire.
   if(!held||held.expires<=now()){
    await tx.multi();
    await tx.set(deps.keys.lock,JSON.stringify({token:owner,expires:now()+ttl} satisfies Lock));
    const result=await tx.exec();
    closed=true;
    if(result!==null)return true;
   }
  }finally{if(!closed)await tx.unwatch();}
  if(now()>=until)return false;
  await sleep(Math.min(250,20+Math.floor(Math.random()*20*(attempt+1))));
 }
};
export const releaseCreateLock=async(deps:CreateDeps,owner:string):Promise<void>=>{
 for(let attempt=0;attempt<8;attempt++){
  const tx=await deps.store.watch(deps.keys.lock);
  let closed=false;
  try{
   const held=parseLock(await deps.store.get(deps.keys.lock));
   if(!held||held.token!==owner)return; // Expired and taken over: never delete another request's lock.
   await tx.multi();
   await tx.del(deps.keys.lock);
   const result=await tx.exec();
   closed=true;
   if(result!==null)return;
  }finally{if(!closed)await tx.unwatch();}
 }
};

// ---------------------------------------------------------------- planning
const plan=async(deps:CreateDeps,req:CreateRequest,now:number):Promise<Plan|CreateResult>=>{
 const g=await freshState(deps,await readGameRaw(deps),now);
 let by=req.by.toLowerCase(),kind:ChallengeKind=req.kind??'regular',theme=(req.theme??'').trim(),mode:AiMode=req.mode??'free',nsfw=req.nsfw===true;
 let durationHours:DurationHours=req.durationHours??24,letterCount:LetterCount=req.letterCount??4;
 const choiceWindowHours:ChoiceHours=req.choiceWindowHours??1,blitzVoteSeconds:BlitzVoteSeconds=req.blitzVoteSeconds??60;
 const automated=req.auto!==undefined;
 if(automated){
  const settings=autoSettings(g);
  if(req.auto==='refill'&&autoDeficit(g)<=0)return {status:'skipped',reason:'The Arena is at its target or all automatic slots are occupied.'};
  if(req.auto==='create'&&liveCount(g)>=10)throw Error('Ten live challenges already exist.');
  by=AUTO_HOST;kind='regular';mode='free';nsfw=false;
  theme=randomAutoTheme(g);
  letterCount=randomAutoLetterCount(settings.letters);
  durationHours=settings.durationHours;
 }else{
  // Same person, same kind, same theme within a minute is a double submit:
  // answer with the challenge already published instead of posting again.
  const recent=parseRecent(await deps.store.get(deps.keys.recent),now);
  const dup=recent.find(r=>r.user===by&&r.kind===kind&&r.theme===normTheme(theme));
  if(dup){
   const existing=g.boards.find(b=>b.id===dup.boardId);
   if(existing)return {status:'duplicate',board:existing,postId:dup.postId};
  }
 }
 if(req.winnerOfBoard!==undefined)checkWinnerReward(g,req.winnerOfBoard,by,now);
 const slot=availableSlots(g,by,kind,now)[0];
 if(!slot)throw Error(kind==='winner'?'Win a challenge to unlock Winner’s Choice. Only one can be hosted at a time.':'All your regular hosting slots are occupied.');
 const letters=randomLetters(letterCount);
 // Dry run on a copy: throws the same validation errors start() always has.
 const trial=structuredClone(g);
 const b=start(trial,theme,mode,now,letters,slot,by,kind,nsfw,durationHours,choiceWindowHours,letterCount,blitzVoteSeconds,kind!=='blitz');
 return {id:b.id,now,by,kind,theme:b.theme,mode,nsfw,durationHours,choiceWindowHours,letterCount,blitzVoteSeconds,letters,slot,automated,winnerOfBoard:req.winnerOfBoard};
};

// ---------------------------------------------------------------- commit
const commit=async(deps:CreateDeps,p:Plan,postId:string):Promise<Board>=>{
 const now=deps.now??Date.now;
 return optimisticRetry<CreateTx,Board>(
  async()=>{
   const g=JSON.parse(await readGameRaw(deps)) as Game;
   return deps.store.watch(deps.keys.game,deps.keys.recent,...deps.shardKeys(g));
  },
  async tx=>{
   const g=await freshState(deps,await readGameRaw(deps),now());
   // The number is already in the Reddit title, so it must still be free.
   if(g.nextId!==p.id)throw new LostCreationRace('The Arena changed while publishing. Please try again.');
   if(p.winnerOfBoard!==undefined)checkWinnerReward(g,p.winnerOfBoard,p.by,p.now);
   const b=start(g,p.theme,p.mode,p.now,p.letters,p.slot,p.by,p.kind,p.nsfw,p.durationHours,p.choiceWindowHours,p.letterCount,p.blitzVoteSeconds,p.kind!=='blitz');
   b.postId=postId;
   if(p.automated)b.autoGenerated=true;
   // Winning players can contribute a new theme to the shared rotation (unchanged behavior).
   if(p.kind==='winner'&&!g.themes.some(t=>t.toLowerCase()===b.theme.toLowerCase()))g.themes.push(b.theme);
   if(p.winnerOfBoard!==undefined)boardById(g,p.winnerOfBoard).phase='done';
   const recent=parseRecent(await deps.store.get(deps.keys.recent),now());
   if(!p.automated)recent.push({user:p.by,kind:p.kind,theme:normTheme(p.theme),at:now(),boardId:b.id,postId});
   await tx.multi();
   await tx.set(deps.keys.game,JSON.stringify(g));
   await tx.set(deps.keys.recent,JSON.stringify(recent.slice(-RECENT_LIMIT)));
   const result=await tx.exec();
   if(result===null)return {ok:false as const};
   return {ok:true as const,value:b};
  },
  tx=>tx.unwatch()
 );
};

// ---------------------------------------------------------------- public entry point
export const createChallenge=async(deps:CreateDeps,req:CreateRequest):Promise<CreateResult>=>{
 const owner=token(),now=deps.now??Date.now;
 if(!await acquireCreateLock(deps,owner,req.waitMs??15_000))return {status:'busy'};
 try{
  const p=await plan(deps,req,now());
  if('status' in p)return p;
  let post:{id:string};
  try{
   post=await deps.submitPost({title:challengeTitle(p.id,p.theme,p.kind,p.nsfw),theme:p.theme,nsfw:p.nsfw,automated:p.automated});
  }catch(e){
   deps.log?.('Challenge Reddit post creation failed',e);
   throw Error('Reddit could not publish this challenge: '+(e instanceof Error?e.message:'Unexpected error.'));
  }
  try{
   const board=await commit(deps,p,post.id);
   return {status:'created',board,postId:post.id};
  }catch(e){
   deps.log?.('Challenge post '+post.id+' could not be saved; removing it',e);
   if(deps.removePost){try{await deps.removePost(post.id);}catch(cleanup){deps.log?.('Orphan challenge post cleanup failed for '+post.id,cleanup);}}
   throw e;
  }
 }finally{
  await releaseCreateLock(deps,owner);
 }
};

/** Mark challenges whose Reddit posts were removed, without overwriting
 * concurrent game writes. Reddit lookups happen before this, outside the transaction.
 */
export const markRemovedChallenges=async(deps:Pick<CreateDeps,'store'|'keys'>,boardIds:number[]):Promise<number>=>{
 if(!boardIds.length)return 0;
 const ids=new Set(boardIds);
 return optimisticRetry<CreateTx,number>(
  ()=>deps.store.watch(deps.keys.game),
  async tx=>{
   const raw=await deps.store.get(deps.keys.game);
   if(!raw)throw Error('Arena game missing.');
   const g=JSON.parse(raw) as Game;
   let changed=0;
   for(const b of g.boards){
    if(!ids.has(b.id)||!(b.phase==='open'||b.phase==='voting'||b.phase==='choice'))continue;
    b.phase='dismissed';b.archived=true;
    b.discardedReason='Reddit challenge post was removed; new challenges may be published';
    changed++;
   }
   if(!changed){await tx.unwatch();return {ok:true as const,value:0};}
   await tx.multi();
   await tx.set(deps.keys.game,JSON.stringify(g));
   const result=await tx.exec();
   return result===null?{ok:false as const}:{ok:true as const,value:changed};
  },
  tx=>tx.unwatch()
 );
};
