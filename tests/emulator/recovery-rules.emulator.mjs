// tests/emulator/recovery-rules.emulator.mjs — account recovery rules (3.2.11) on the real rules engine.
// Local emulator only. Usage: node tests/emulator/recovery-rules.emulator.mjs <firebase-database-emulator.jar> [rules file]
// The writes below are deliberately separate from api/_recovery.js, so that a test can also send wrong ones.
import {readFileSync} from 'fs';import {spawn} from 'child_process';import {createHash,randomBytes} from 'crypto';
const B=(()=>{const NOW={'.sv':'timestamp'};
const ev=(u,t,id)=>({[`accountEvents/${u}/${id}`]:{at:NOW,type:t}});
const no=(u,t,gs,id)=>Object.fromEntries(gs.map(g=>[`securityNotices/${g}/${id}`,{at:NOW,type:t,uid:u}]));
const enroll=(u,h,id)=>({[`recoveryCodes/${h}`]:{uid:u,createdAt:NOW},[`userRecovery/${u}`]:{hash:h,createdAt:NOW,how:'enroll'},...ev(u,'enrolled',id)});
const recover=({u,old,oldCreated,next,claim,sec,key,gs=[],id})=>({[`recoveryCodes/${old}`]:{uid:u,createdAt:oldCreated,usedAt:NOW,claim,next},[`recoveryCodes/${next}`]:{uid:u,createdAt:NOW},[`userRecovery/${u}`]:{hash:next,createdAt:NOW,how:'recover'},[`sessionCutoff/${u}`]:sec,[`recoveryReplace/${u}`]:null,[`userAgentTokens/${u}`]:null,...(key?{[`agentTokens/${key}`]:null}:{}),...ev(u,'recovered',id),...no(u,'recovered',gs,id)});
const request=(u,gs,id)=>({[`recoveryReplace/${u}`]:{at:NOW},...ev(u,'replace_requested',id),...no(u,'replace_requested',gs,id)});
const cancel=(u,gs,id)=>({[`recoveryReplace/${u}`]:null,...ev(u,'replace_cancelled',id),...no(u,'replace_cancelled',gs,id)});
const replace=(u,old,next,gs,id)=>({[`recoveryCodes/${old}`]:null,[`recoveryCodes/${next}`]:{uid:u,createdAt:NOW},[`userRecovery/${u}`]:{hash:next,createdAt:NOW,how:'replace'},[`recoveryReplace/${u}`]:null,...ev(u,'replaced',id),...no(u,'replaced',gs,id)});

return{NOW,enroll,recover,request,cancel,replace}})();
const [JAR,RULES=new URL('../../firebase-rules.json',import.meta.url)]=process.argv.slice(2),PORT=9331,P='demo-r1',NS=P+'-rtdb',H=`http://127.0.0.1:${PORT}`;
const em=spawn('java',['-jar',JAR,'--host','127.0.0.1','--port',String(PORT)],{stdio:'ignore'});
const b=o=>Buffer.from(JSON.stringify(o)).toString('base64url'),sl=ms=>new Promise(r=>setTimeout(r,ms)),sha=s=>createHash('sha256').update(s).digest('hex'),sec=()=>Math.floor(Date.now()/1000);
const tok=(u,age,c={})=>{const n=sec();return `${b({alg:'none',typ:'JWT'})}.${b({sub:u,user_id:u,aud:P,iss:'https://securetoken.google.com/'+P,iat:n,exp:n+3600,auth_time:n-age,firebase:{sign_in_provider:c.srv?'custom':'anonymous',identities:{}},...c})}.`};
const q=async(m,p,t,body)=>{const r=await fetch(`${H}/${p}.json?ns=${NS}${t==='own'||!t?'':'&auth='+t}`,{method:m,headers:t==='own'?{Authorization:'Bearer owner'}:{},body:body===undefined?undefined:JSON.stringify(body)});let j=null;try{j=await r.json()}catch{}return{ok:r.ok,j}};
let bad=0,n=0;const ck=(name,got,want=true)=>{n++;if(got!==want){bad++;console.log('FAIL',name,'got',got)}else if(process.env.V)console.log('ok  ',name)};
const OLD=864000,dev=u=>tok(u,OLD),nw=u=>tok(u,0),rec=u=>tok(u,0,{srv:'rec'}),acct=(u,ca)=>tok(u,0,{srv:'acct',ca:ca??sec()-OLD}),W=(t,o)=>q('PATCH','',t,o).then(r=>r.ok),id=()=>randomBytes(8).toString('hex'),h=()=>sha(randomBytes(16)),own=(p,v)=>q('PUT',p,'own',v);
const rcv=async(u,o,t=rec(u),x={})=>{const created=(await q('GET',`recoveryCodes/${o.old}/createdAt`,'own')).j;return W(t,{...B.recover({u,oldCreated:created,claim:sha('c'),sec:sec(),id:id(),...o}),...x})};
try{for(let i=0;;i++){try{await fetch(H);break}catch(e){if(i>80)throw e;await sl(200)}}
 const L=await fetch(`${H}/.settings/rules.json?ns=${NS}`,{method:'PUT',headers:{Authorization:'Bearer owner'},body:readFileSync(RULES,'utf8')});ck('rules accepted',L.ok);if(!L.ok){console.log((await L.text()).slice(0,600));throw 0}
 const roll=(e,r,a={})=>own('recoveryRollout',{enroll:e,recover:r,allow:a});
 const fam=(g,us)=>own('groups/'+g,{info:{name:'S'},members:Object.fromEntries(us.map(u=>[u,{id:u,name:u}])),items:{a:{name:'m'}}}).then(()=>Promise.all(us.map(u=>own(`users/${u}/groups/${g}`,{groupName:'S'}))));
 ck('U4 create family without a code',await W(dev('N'),{'groups/100009/info':{name:'S',code:'100009'},'groups/100009/members/N':{name:'n',id:'N',joined:1}}));ck('U4 take over an existing family',await W(dev('Q'),{'groups/100009/info':{name:'S'},'groups/100009/members/Q':{name:'q',id:'Q'}}),false);
 await fam('100001',['U','M']);await fam('100002',['U']);await own('favorites/100001/x',{n:1});await own('manualPrices/100001/1/x',{price:1});await own('notifications/100001/x',{n:1});await own('userPriceOverrides/U/1/x',{price:2});
 const h1=h(),h2=h(),h3=h();
 // rollout
 ck('L off: enroll refused',await W(acct('U'),B.enroll('U',h1,id())),false);
 await roll('list','list',{Z:true});ck('L not on list: refused',await W(acct('U'),B.enroll('U',h1,id())),false);
 await roll('list','list',{U:true});
 ck('R1 ordinary client cannot enroll',await W(dev('U'),B.enroll('U',h1,id())),false);
 ck('wrong srv value',await W(tok('U',0,{srv:'x'}),B.enroll('U',h1,id())),false);ck('srv true',await W(tok('U',0,{srv:true}),B.enroll('U',h1,id())),false);
 ck('acct without ca, no cut-off yet (server always sends ca)',await W(tok('U',0,{srv:'rec'}),B.enroll('U',h1,id())),false);
 ck('server mark older than 60 s',await W(tok('U',61,{srv:'acct',ca:sec()-OLD}),B.enroll('U',h1,id())),false);
 ck('R3 other user record',await W(acct('M'),B.enroll('U',h1,id())),false);
 ck('list readable by client',(await q('GET','recoveryRollout',dev('U'))).ok,false);ck('L3 client changes list',await W(dev('U'),{'recoveryRollout/enroll':'all'}),false);ck('L3 srv changes list',await W(rec('U'),{'recoveryRollout/enroll':'all'}),false);
 ck('enroll',await W(acct('U'),B.enroll('U',h1,id())));ck('C4 second enroll',await W(acct('U'),B.enroll('U',h2,id())),false);
 ck('R4 code readable',(await q('GET','recoveryCodes/'+h1,dev('U'))).ok,false);ck('own status',(await q('GET','userRecovery/U',dev('U'))).ok);ck('foreign status',(await q('GET','userRecovery/U',dev('M'))).ok,false);
 ck('device cannot delete code',await W(dev('U'),{'userRecovery/U':null}),false);ck('srv cannot delete code',await W(acct('U'),{'userRecovery/U':null}),false);
 // index
 ck('A8 hide family',await W(dev('U'),{'users/U/groups/100001':null}),false);ck('A8 set null whole list',await W(dev('U'),{'users/U/groups':null}),false);
 ck('profile write 3.2.10',await W(dev('U'),{'users/U/userId':'U','users/U/lastSeen':1,'users/U/displayName':'a'}));ck('group entry update',await W(dev('U'),{'users/U/groups/100001/role':'member'}));
 // agent + invite
 const K='a'.repeat(64),K2='b'.repeat(64);ck('agent key',await W(dev('U'),{'userAgentTokens/U':{token:K,createdAt:1},['agentTokens/'+K]:{uid:'U'}}));ck('A1 unrecorded key',(await q('PUT','agentTokens/'+K2,dev('U'),{uid:'U'})).ok,false);
 const tk=c=>c.repeat(22),inv=(t,g,u,s,at)=>q('PUT','groupInvites/'+t,s,{g,n:'S',by:u,exp:Date.now()+1e8,...(at?{at:B.NOW}:{})}).then(r=>r.ok),join=(t,g,u)=>W(dev(u),{[`groups/${g}/members/${u}`]:{name:'x',id:u,joined:1,invite:t},[`groupInvites/${t}/usedBy`]:u});
 ck('invite 3.2.10',await inv(tk('A'),'100001','U',dev('U')));ck('invite new',await inv(tk('D'),'100001','U',dev('U'),1));ck('faked time',(await q('PUT','groupInvites/'+tk('E'),dev('U'),{g:'100001',n:'S',by:'U',exp:Date.now()+1e6,at:Date.now()+9e6})).ok,false);
 // departure
 ck('D6 unrecorded leave with code',await W(dev('U'),{'groups/100002/members/U':null}),false);
 ck('D6 recorded leave with list entry',await W(dev('U'),{'groups/100002/members/U':null,'groups/100002/left/U':B.NOW,'users/U/groups/100002':null}));ck('self-return before recovery',(await q('PUT','groups/100002/members/U',dev('U'),{id:'U',name:'U'})).ok,false);
 ck('no code leaves as before',await W(dev('M'),{'groups/100001/members/M':null}));await own('groups/100001/members/M',{id:'M',name:'M'});
 // replacement
 ck('P request by client',await W(dev('U'),B.request('U',['100001'],id())),false);ck('P request',await W(acct('U'),B.request('U',['100001'],id())));ck('P second',await W(acct('U'),B.request('U',['100001'],id())),false);
 ck('P1 too early',await W(acct('U'),B.replace('U',h1,h2,['100001'],id())),false);
 for(const [age,want] of [[259200000-5000,false],[604800000+259200000+5000,false],[259200000+5000,true]]){await own('recoveryReplace/U/at',Date.now()-age);ck('P1 age '+age,await W(acct('U'),B.replace('U',h1,h2,['100001'],id())),want)}
 ck('old code gone, new active',(await q('GET','userRecovery/U/hash','own')).j===h2&&(await q('GET','recoveryCodes/'+h1,'own')).j===null);
 ck('P restart',await W(acct('U'),B.request('U',['100001'],id())));ck('P3 cancel',await W(acct('U'),B.cancel('U',['100001'],id())));ck('request again',await W(acct('U'),B.request('U',['100001'],id())));
 // recovery
 ck('client recovers',await rcv('U',{old:h2,next:h3},nw('U')),false);ck('acct session recovers',await rcv('U',{old:h2,next:h3},acct('U')),false);
 ck('rec mark older than 60 s',await rcv('U',{old:h2,next:h3,key:K},tok('U',61,{srv:'rec'})),false);
 ck('used code',await rcv('U',{old:h1,next:h3}),false);ck('unknown',await rcv('U',{old:h(),next:h3}),false);
 ck('other user srv',await rcv('U',{old:h2,next:h3},rec('M')),false);
 for(const [w,x] of [['no cut-off',{'sessionCutoff/U':null}],['old cut-off',{'sessionCutoff/U':sec()-500}],['future cut-off',{'sessionCutoff/U':sec()+500}],['agent key kept',{'userAgentTokens/U':{token:K,createdAt:1}}],['replacement kept',{'recoveryReplace/U':{at:B.NOW}}],['next same',{['userRecovery/U']:{hash:h2,createdAt:B.NOW,how:'recover'}}]])ck('incomplete: '+w,await rcv('U',{old:h2,next:h3,key:K},rec('U'),x),false);
 {const x=B.recover({u:'U',old:h2,oldCreated:1,next:h3,claim:sha('c'),sec:sec(),id:id()});delete x['recoveryCodes/'+h2];ck('incomplete: code not used up',await W(rec('U'),x),false)}
 await roll('list','off',{U:true});ck('L4 recover off',await rcv('U',{old:h2,next:h3,key:K}),false);await roll('list','list',{U:true});
 await sl(1100);
 const nx=[...Array(20)].map(h),rs=await Promise.all(nx.map(x=>rcv('U',{old:h2,next:x,key:K,gs:['100001']})));ck('I6 exactly one of 20',rs.filter(Boolean).length===1);const act=(await q('GET','userRecovery/U/hash','own')).j;ck('winner active',act===nx[rs.indexOf(true)]);ck('losers left nothing',Object.keys((await q('GET','recoveryCodes','own')).j).length===2);
 await sl(1100);
 for(const p of ['groups/100001','groups/100001/members/U','favorites/100001','manualPrices/100001','notifications/100001','users/U','userPriceOverrides/U','userRecovery/U','recoveryReplace/U','accountEvents/U','securityNotices/100001','userAgentTokens/U','groupInvites/'+tk('A')])ck('V1 old read '+p,(await q('GET',p,dev('U'))).ok,false),ck('new read '+p,(await q('GET',p,nw('U'))).ok);
 for(const p of ['groups/100001/items/z','groups/100001/info/name','groups/100001/members/U/name','favorites/100001/z','manualPrices/100001/1/z','notifications/100001/z','users/U/lastSeen','userPriceOverrides/U/1/z','analytics/events/2026-12-27/z'])ck('V1 old write '+p,(await q('PUT',p,dev('U'),p.includes('analytics')?{event:'a',ts:1,group:'1',platform:'a'}:'v')).ok,false),ck('new write '+p,(await q('PUT',p,nw('U'),p.includes('analytics')?{event:'a',ts:1,group:'1',platform:'a'}:'v')).ok);
 ck('revoked reads own cut-off',(await q('GET','sessionCutoff/U',dev('U'))).ok);ck('others not',(await q('GET','sessionCutoff/U',dev('M'))).ok,false);ck('clear own cut-off',await W(nw('U'),{'sessionCutoff/U':null}),false);ck('srv clears cut-off',await W(rec('U'),{'sessionCutoff/U':null}),false);
 ck('V7 revoked ca request',await W(acct('U'),B.request('U',['100001'],id())),false);ck('fresh ca request',await W(acct('U',sec()),B.request('U',['100001'],id())));ck('fresh cancel',await W(acct('U',sec()),B.cancel('U',['100001'],id())));
 ck('A1 key gone',(await q('GET','agentTokens/'+K,'own')).j===null);ck('A2 new key',await W(nw('U'),{'userAgentTokens/U':{token:K2,createdAt:1},['agentTokens/'+K2]:{uid:'U'}}));
 ck('V5 old invite 3.2.10',await join(tk('A'),'100001','T'),false);ck('V5 old invite new form',await join(tk('D'),'100001','T'),false);await sl(1000);ck('new invite',await inv(tk('F'),'100001','U',nw('U'),1));ck('new invite works',await join(tk('F'),'100001','T'));
 ck('D6 undo',await W(nw('U'),{'groups/100002/members/U':{id:'U',name:'U'}}));ck('D6 leave by choice',await W(nw('U'),{'groups/100002/members/U':null,'groups/100002/left/U':B.NOW}));ck('no return',await W(nw('U'),{'groups/100002/members/U':{id:'U',name:'U'}}),false);
 ck('revoked records departure',await W(dev('U'),{'groups/100001/left/U':B.NOW}),false);
 ck('I9 second recovery in 15 min',await rcv('U',{old:act,next:h3}),false);await own('sessionCutoff/U',sec()-901);ck('I9 after 15 min',await rcv('U',{old:act,next:h3}));
 {const g=x=>tok('M',30,{rxp:sec()+x});ck('sign-in token used in time',(await q('GET','users/M',g(-29))).ok);ck('sign-in token used after its deadline',(await q('GET','users/M',g(-31))).ok,false);ck('late: family',(await q('GET','groups/100001',g(-31))).ok,false);ck('late: write',(await q('PUT','groups/100001/items/l',g(-31),{name:'l'})).ok,false);ck('late: rxp text',(await q('GET','users/M',tok('M',30,{rxp:'x'}))).ok,false)}
 // notices
 const N='securityNotices/100001';const any=Object.keys((await q('GET',N,'own')).j)[0];
 ck('N members read',(await q('GET',N,dev('M'))).ok);ck('N3 stranger',(await q('GET',N,dev('X'))).ok,false);
 for(const [w,t,o] of [['add',dev('M'),{[N+'/f']:{at:B.NOW,type:'recovered',uid:'M'}}],['edit',dev('M'),{[`${N}/${any}/type`]:'replaced'}],['delete',dev('M'),{[`${N}/${any}`]:null}],['srv edits',rec('U'),{[`${N}/${any}`]:{at:B.NOW,type:'replaced',uid:'U'}}],['srv in the name of another',rec('U'),{[N+'/g']:{at:B.NOW,type:'recovered',uid:'M'}}],['srv of non-member',rec('X'),{[N+'/g']:{at:B.NOW,type:'recovered',uid:'X'}}],['text',rec('U'),{[N+'/g']:{at:B.NOW,type:'recovered',uid:'U',x:'<b>'}}]])ck('N2 '+w,await W(t,o),false);
 await own(`${N}/old`,{at:Date.now()-31536000000-5000,type:'recovered',uid:'U'});await own(`${N}/yng`,{at:Date.now()-31536000000+60000,type:'recovered',uid:'U'});ck('N4 old',await W(dev('M'),{[N+'/old']:null}));ck('N4 younger',await W(dev('M'),{[N+'/yng']:null}),false);
 ck('unauthenticated',(await q('GET','groups/100001')).ok,false);
}finally{em.kill();console.log(`${n-bad}/${n}`);process.exit(bad?1:0)}
