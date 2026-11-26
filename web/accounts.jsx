// Accounts: the super admin's users dashboard, plus the sign-in helpers for
// email verification and "forgot password".
import React,{useEffect,useMemo,useState} from 'react';
import{Users,RefreshCw,Search,ShieldCheck,ShieldAlert,MailCheck,MailWarning,Ban,Undo2,Send,BadgeCheck,Clock,Mail,Crown,Printer}from'lucide-react';
import {api} from './api.js';

const when=iso=>{
 if(!iso)return '—';
 const d=new Date(iso),diff=Date.now()-d;
 if(diff<60000)return 'just now';
 if(diff<3600000)return Math.round(diff/60000)+' min ago';
 if(diff<86400000)return Math.round(diff/3600000)+' h ago';
 return d.toLocaleDateString(undefined,{day:'numeric',month:'short',year:d.getFullYear()===new Date().getFullYear()?undefined:'numeric'});
};
const fullTime=iso=>iso?new Date(iso).toLocaleString():'';

export function AccountsPage({currentUser}){
 const [data,setData]=useState(null);
 const [err,setErr]=useState('');
 const [note,setNote]=useState('');
 const [filter,setFilter]=useState('all');
 const [query,setQuery]=useState('');
 const [busy,setBusy]=useState('');
 const [testTo,setTestTo]=useState('');

 const load=async()=>{try{setData(await api('/admin/accounts'));setErr('')}catch(e){setErr(e.message)}};
 useEffect(()=>{load();const t=setInterval(load,30000);return()=>clearInterval(t)},[]);

 const accounts=data?.accounts||[];
 const counts=useMemo(()=>({
  all:accounts.length,
  verified:accounts.filter(a=>a.emailVerified&&!a.blocked).length,
  pending:accounts.filter(a=>!a.emailVerified&&!a.blocked).length,
  blocked:accounts.filter(a=>a.blocked).length
 }),[accounts]);
 const shown=accounts
  .filter(a=>filter==='all'||(filter==='verified'&&a.emailVerified&&!a.blocked)||(filter==='pending'&&!a.emailVerified&&!a.blocked)||(filter==='blocked'&&a.blocked))
  .filter(a=>!query.trim()||[a.name,a.email,a.farmId].join(' ').toLowerCase().includes(query.trim().toLowerCase()))
  .sort((a,b)=>Date.parse(b.createdAt||0)-Date.parse(a.createdAt||0));

 async function act(a,action,label){
  let body={};
  if(action==='block'){
   const reason=prompt(`Block ${a.email}?\n\nThey are signed out at once and can't sign in until you unblock them. Their printers keep being monitored.\n\nReason (optional, only you see it):`,'');
   if(reason===null)return;
   body={reason};
  }
  if(action==='verify'&&!confirm(`Mark ${a.email} as verified without the email link? Only do this if you know the address is theirs.`))return;
  setBusy(a.id+action);setNote('');setErr('');
  try{await api(`/admin/accounts/${a.id}/${action}`,{method:'POST',body:JSON.stringify(body)});setNote(label);await load()}
  catch(e){setErr(e.message)}
  finally{setBusy('')}
 }
 async function sendTest(){
  setBusy('test');setNote('');setErr('');
  try{const r=await api('/admin/mail-test',{method:'POST',body:JSON.stringify({to:testTo.trim()})});setNote(r.message)}
  catch(e){setErr(e.message)}
  finally{setBusy('')}
 }

 const mail=data?.mail;
 return <section className="ftPage acctPage">
  <div className="monitorTitle">
   <div><h1>Users</h1><p>Everyone who can sign in: who signed up, whether their email is verified, and who is blocked</p></div>
   <button className="ftBtn" onClick={load}><RefreshCw size={15}/> Refresh</button>
  </div>

  {mail&&!mail.configured&&<div className="ftNotice is-error acctMailWarn" role="status">
   <MailWarning size={16}/><span><strong>Email isn't set up yet.</strong> New sign-ups can't get their verification link and "Forgot password" won't work. Add the SMTP settings to the farm server's <code>.env</code> file (see README → Email), then restart it. Until then you can verify people here by hand.</span>
  </div>}

  <div className="acctStats" role="group" aria-label="Filter accounts">
   {[['all','All accounts',Users],['verified','Verified',ShieldCheck],['pending','Waiting for email',Clock],['blocked','Blocked',Ban]].map(([k,label,Icon])=>
    <button key={k} type="button" className={'maintStat acctStat is-'+k+(filter===k?' is-active':'')} aria-pressed={filter===k} onClick={()=>setFilter(k)}>
     <Icon size={16}/><strong>{counts[k]}</strong><span>{label}</span>
    </button>)}
  </div>

  <div className="acctTools">
   <label className="ftSearch"><Search size={15}/><input value={query} onChange={e=>setQuery(e.target.value)} placeholder="Search name, email or farm ID" aria-label="Search accounts"/></label>
  </div>

  {err&&<div className="ftNotice is-error" role="alert">{err}</div>}
  {note&&<div className="ftNotice" role="status">{note}</div>}

  {!data&&!err&&<p className="ftEmpty">Loading accounts…</p>}
  {data&&!shown.length&&<p className="ftEmpty">{query?'No accounts match your search.':filter==='all'?'No accounts yet.':'No accounts in this group.'}</p>}

  <div className="acctList">
   {shown.map(a=>{
    const me=a.id===currentUser?.id;
    return <article key={a.id} className={'acctRow'+(a.blocked?' is-blocked':'')}>
     <div className="acctWho">
      <span className="acctAvatar" aria-hidden="true">{(a.name||a.email||'?').trim()[0]?.toUpperCase()}</span>
      <div>
       <strong>{a.name||a.email.split('@')[0]}{me&&<small> (you)</small>}</strong>
       <span className="acctEmail">{a.email}</span>
       <span className="acctTags">
        {a.superAdmin?<span className="ftPill is-running"><Crown size={11}/> Super admin</span>
         :<span className="ftPill">{a.role==='admin'?'Admin':a.role==='member'?'Member':'Guest'}</span>}
        {a.farmId&&<span className="ftPill">{a.farmId}</span>}
        <span className="ftPill">{a.source==='signup'?'Signed up':'Added by admin'}</span>
       </span>
      </div>
     </div>
     <div className="acctState">
      {a.blocked
       ?<span className="ftPill is-fail" title={a.blockedAt?'Blocked '+fullTime(a.blockedAt):''}><Ban size={11}/> Blocked</span>
       :a.emailVerified
        ?<span className="ftPill is-pass" title={a.verifiedAt?'Verified '+fullTime(a.verifiedAt):'Verified'}><BadgeCheck size={11}/> Email verified</span>
        :<span className="ftPill is-warn"><MailWarning size={11}/> Not verified</span>}
      {a.blocked&&a.blockedReason&&<small className="acctReason">“{a.blockedReason}”</small>}
      {!a.emailVerified&&!a.blocked&&a.verifySentAt&&<small>Link sent {when(a.verifySentAt)}</small>}
     </div>
     <dl className="acctFacts">
      <div><dt>Joined</dt><dd title={fullTime(a.createdAt)}>{when(a.createdAt)}</dd></div>
      <div><dt>Last sign-in</dt><dd title={fullTime(a.lastLoginAt)}>{a.lastLoginAt?when(a.lastLoginAt):'Never'}</dd></div>
      <div><dt><Printer size={11}/> Printers</dt><dd>{a.printers}</dd></div>
     </dl>
     <div className="acctActions">
      {a.superAdmin?<small className="acctLocked">Can't be blocked</small>:<>
       {!a.emailVerified&&!a.blocked&&<>
        <button className="ftBtn small" disabled={!mail?.configured||busy===a.id+'resend'} onClick={()=>act(a,'resend','New verification link sent to '+a.email)} title={mail?.configured?'':'Email is not set up'}><Send size={13}/> Resend link</button>
        <button className="ftBtn small" disabled={busy===a.id+'verify'} onClick={()=>act(a,'verify',a.email+' is now verified')}><MailCheck size={13}/> Verify by hand</button>
       </>}
       {a.blocked
        ?<button className="ftBtn small" disabled={busy===a.id+'unblock'} onClick={()=>act(a,'unblock',a.email+' can sign in again')}><Undo2 size={13}/> Unblock</button>
        :<button className="ftBtn small danger" disabled={busy===a.id+'block'} onClick={()=>act(a,'block',a.email+' is blocked and signed out')}><Ban size={13}/> Block</button>}
      </>}
     </div>
    </article>;
   })}
  </div>

  {mail&&<div className="acctMail">
   <div><Mail size={15}/><span>{mail.configured?<>Emails are sent from <strong>{mail.from}</strong>. Links point to <strong>{data.appUrl}</strong>.</>:'Email is not set up.'}{mail.lastError&&<><br/><span className="acctMailErr">Last send failed {when(mail.lastError.at)}: {mail.lastError.message}</span></>}</span></div>
   {mail.configured&&<div className="acctMailTest">
    <input type="email" value={testTo} onChange={e=>setTestTo(e.target.value)} placeholder={currentUser?.email||'you@example.com'} aria-label="Send a test email to"/>
    <button className="ftBtn small" disabled={busy==='test'} onClick={sendTest}><Send size={13}/> {busy==='test'?'Sending…':'Send test email'}</button>
   </div>}
  </div>}
 </section>;
}

// Message shown on the sign-in page after following an emailed link
export function readAuthLink(){
 const q=new URLSearchParams(window.location.search);
 const verified=q.get('verified'),reset=q.get('reset');
 if(verified||reset){
  // Keep the token out of the address bar and browser history
  window.history.replaceState(null,'',window.location.pathname);
 }
 if(reset)return {mode:'reset',token:reset};
 if(verified==='1')return {notice:'Your email is verified. Sign in to continue.'};
 if(verified==='expired')return {error:'That verification link has expired. Sign in with your email and password to get a new one.'};
 if(verified)return {error:'That verification link is not valid or was already used. If you can\'t sign in, ask for a new link.'};
 return {};
}
