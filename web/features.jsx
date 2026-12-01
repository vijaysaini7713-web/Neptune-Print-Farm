// Maintenance log, printer stress test and LAN printer discovery.
import React,{useEffect,useMemo,useRef,useState} from 'react';
import{Wrench,RefreshCw,CheckCircle2,Undo2,Trash2,Search,AlertTriangle,OctagonAlert,CircleAlert,Info,Activity,X,Play,Square,Thermometer,Move,Grid3x3,History,ShieldAlert,Radar,Plus,Printer,Wifi,Check,ScanSearch,ChevronRight,Flame,Crosshair}from'lucide-react';
import {api} from './api.js';
import {LiveLevelling} from './levelling.jsx';

// ---- Shared bits ---------------------------------------------------------------
const SEV_META={
 critical:{label:'Critical',Icon:OctagonAlert},
 error:{label:'Error',Icon:CircleAlert},
 warning:{label:'Warning',Icon:AlertTriangle},
 info:{label:'Info',Icon:Info}
};
const CAT_LABEL={console:'Console',connection:'Connection',temperature:'Temperature',firmware:'Firmware / config',storage:'Storage',host:'Printer host',app:'Farm app','stress-test':'Stress test',alert:'Printer alert'};
const VERDICT_LABEL={pass:'Pass',warn:'Check',fail:'Fail',skipped:'Skipped',pending:'Waiting',running:'Running',cancelled:'Stopped'};
const when=iso=>{const d=new Date(iso);return Number.isNaN(d.getTime())?'—':d.toLocaleString([],{dateStyle:'medium',timeStyle:'short'})};
const ago=iso=>{const s=(Date.now()-Date.parse(iso))/1000;if(!Number.isFinite(s))return'';if(s<60)return'just now';if(s<3600)return Math.round(s/60)+' min ago';if(s<86400)return Math.round(s/3600)+' h ago';return Math.round(s/86400)+' d ago'};
const secs=n=>n==null?'—':n<90?Math.round(n)+' s':Math.floor(n/60)+' m '+Math.round(n%60)+' s';

export function StatusPill({status}){
 const Icon=status==='pass'?CheckCircle2:status==='fail'?CircleAlert:status==='warn'?AlertTriangle:status==='running'?RefreshCw:null;
 return <span className={'ftPill is-'+status}>{Icon&&<Icon size={12} className={status==='running'?'spin':''}/>}{VERDICT_LABEL[status]||status}</span>;
}

// Report errors from the dashboard itself to the maintenance log (rate limited server side)
let lastClientError=0;
export function reportClientError(message,where){
 const now=Date.now();
 if(!message||now-lastClientError<5000)return;
 lastClientError=now;
 fetch('/api/maintenance/client-error',{method:'POST',credentials:'same-origin',headers:{'content-type':'application/json'},body:JSON.stringify({message:String(message).slice(0,300),where})}).catch(()=>{});
}

// ---- Maintenance / troubleshooting page ---------------------------------------
export function MaintenancePage({printers,canEdit,onOpenStressTest}){
 const [data,setData]=useState(null);
 const [err,setErr]=useState('');
 const [tab,setTab]=useState('log');
 const [status,setStatus]=useState('open');
 const [severity,setSeverity]=useState('all');
 const [printer,setPrinter]=useState('all');
 const [category,setCategory]=useState('all');
 const [query,setQuery]=useState('');
 const [busy,setBusy]=useState('');
 const [reports,setReports]=useState(null);
 const [openReport,setOpenReport]=useState(null);

 async function load(){
  try{setData(await api('/maintenance'));setErr('')}catch(e){setErr(e.message)}
 }
 async function loadReports(){try{setReports(await api('/stress-tests'))}catch(e){setErr(e.message)}}
 useEffect(()=>{load();const t=setInterval(load,30000);return()=>clearInterval(t)},[]);
 useEffect(()=>{if(tab==='tests')loadReports()},[tab]);

 const entries=data?.entries||[];
 const q=query.trim().toLowerCase();
 const shown=entries.filter(e=>(status==='all'||(status==='open'?!e.resolved:e.resolved))&&(severity==='all'||e.severity===severity)&&
  (printer==='all'||e.printerId===printer)&&(category==='all'||e.category===category)&&
  (!q||[e.message,e.printerName,e.hint].some(v=>v?.toLowerCase().includes(q))));
 const printerOptions=useMemo(()=>{
  const m=new Map(entries.map(e=>[e.printerId,e.printerName]));
  for(const p of printers)m.set(p.id,p.name);
  return [...m.entries()].sort((a,b)=>a[0]==='system'?1:b[0]==='system'?-1:String(a[1]).localeCompare(String(b[1]),undefined,{numeric:true}));
 },[entries,printers]);

 async function act(label,fn){
  setBusy(label);setErr('');
  try{await fn();await load()}catch(e){setErr(e.message)}finally{setBusy('')}
 }
 const setResolved=(ids,resolved)=>act('resolve',()=>api('/maintenance',{method:'PATCH',body:JSON.stringify({ids,resolved})}));
 const clear=scope=>{
  const text=scope==='all'?'Delete ALL entries in the maintenance log? This cannot be undone.':'Delete all resolved entries? This cannot be undone.';
  if(!confirm(text))return;
  act('clear',()=>api('/maintenance',{method:'DELETE',body:JSON.stringify({scope})}));
 };
 const runCheck=()=>act('check',()=>api('/maintenance/check',{method:'POST'}));
 const c=data?.counts||{};
 const openShown=shown.filter(e=>!e.resolved);

 return <section className="ftPage maintPage">
  <div className="monitorTitle">
   <div><h1>Maintenance</h1><p>Warnings and errors from printer consoles, connections and the farm app, checked every {data?.intervalMin||5} min</p></div>
   {canEdit&&<button className="ftBtn primary" onClick={runCheck} disabled={busy==='check'}>
    <RefreshCw size={15} className={busy==='check'?'spin':''}/>{busy==='check'?'Checking…':'Run check now'}
   </button>}
  </div>

  <div className="maintSummary" role="group" aria-label="Open issues">
   {[['critical','Critical',c.critical],['error','Errors',c.error],['warning','Warnings',c.warning]].map(([k,label,n])=>{
    const {Icon}=SEV_META[k];
    return <button key={k} type="button" className={'maintStat sev-'+k+(severity===k&&status==='open'?' is-active':'')} onClick={()=>{setStatus('open');setSeverity(severity===k?'all':k)}}>
     <Icon size={16}/><strong>{n??'—'}</strong><span>{label} open</span>
    </button>;
   })}
   <div className="maintStat is-plain"><Activity size={16}/><span>
    {data?.lastCheck?<>Last check {ago(data.lastCheck.at)} · {data.lastCheck.printers} printer{data.lastCheck.printers===1?'':'s'}</>:data?.checking?'Checking now…':'First check runs shortly after start-up'}
    {data?.nextCheckAt&&<small>Next {new Date(data.nextCheckAt).toLocaleTimeString([],{hour:'2-digit',minute:'2-digit'})}</small>}
   </span></div>
  </div>

  <nav className="ftTabs" aria-label="Maintenance sections">
   <button className={tab==='log'?'active':''} aria-current={tab==='log'?'page':undefined} onClick={()=>setTab('log')}><Wrench size={15}/> Troubleshooting log</button>
   <button className={tab==='tests'?'active':''} aria-current={tab==='tests'?'page':undefined} onClick={()=>setTab('tests')}><History size={15}/> Stress test reports</button>
  </nav>

  {err&&<div className="ftNotice is-error" role="alert">{err}</div>}

  {tab==='log'?<>
   <div className="maintFilters">
    <label className="ftSearch"><Search size={15}/><input type="search" aria-label="Search the log" placeholder="Search messages" value={query} onChange={e=>setQuery(e.target.value)}/></label>
    <select aria-label="Status" value={status} onChange={e=>setStatus(e.target.value)}>
     <option value="open">Open ({c.open??0})</option><option value="resolved">Resolved ({c.resolved??0})</option><option value="all">All</option>
    </select>
    <select aria-label="Severity" value={severity} onChange={e=>setSeverity(e.target.value)}>
     <option value="all">All severities</option>{['critical','error','warning','info'].map(s=><option key={s} value={s}>{SEV_META[s].label}</option>)}
    </select>
    <select aria-label="Printer" value={printer} onChange={e=>setPrinter(e.target.value)}>
     <option value="all">All printers</option>{printerOptions.map(([id,name])=><option key={id} value={id}>{name}</option>)}
    </select>
    <select aria-label="Category" value={category} onChange={e=>setCategory(e.target.value)}>
     <option value="all">All categories</option>{(data?.categories||Object.keys(CAT_LABEL)).map(k=><option key={k} value={k}>{CAT_LABEL[k]||k}</option>)}
    </select>
   </div>
   {canEdit&&<div className="maintBulk">
    <span>{shown.length} shown</span>
    <button className="ftBtn" disabled={!openShown.length||busy} onClick={()=>setResolved(openShown.map(e=>e.id),true)}><CheckCircle2 size={14}/> Resolve {openShown.length||''} shown</button>
    <button className="ftBtn" disabled={!c.resolved||busy} onClick={()=>clear('resolved')}><Trash2 size={14}/> Clear resolved</button>
    <button className="ftBtn danger" disabled={!entries.length||busy} onClick={()=>clear('all')}><Trash2 size={14}/> Clear all</button>
   </div>}
   <div className="maintList">
    {!data&&!err&&<p className="ftEmpty">Loading the maintenance log…</p>}
    {data&&!shown.length&&<p className="ftEmpty">{entries.length?'No entries match these filters.':'No warnings logged yet. Checks run every few minutes.'}</p>}
    {shown.map(e=>{
     const {Icon,label}=SEV_META[e.severity]||SEV_META.warning;
     return <article key={e.id} className={'maintEntry sev-'+e.severity+(e.resolved?' is-resolved':'')}>
      <span className="maintSevIcon" aria-hidden="true"><Icon size={16}/></span>
      <div className="maintBody">
       <div className="maintMeta">
        <span className={'maintSev sev-'+e.severity}>{label}</span>
        <strong>{e.printerName}</strong>
        <span>{CAT_LABEL[e.category]||e.category}</span>
        <time dateTime={e.time} title={'First seen '+when(e.time)}>{when(e.time)}</time>
        {e.count>1&&<span className="maintCount" title={'Last seen '+when(e.lastSeen)}>×{e.count} · last {ago(e.lastSeen)}</span>}
       </div>
       <p>{e.message}</p>
       {e.hint&&<p className="maintHint">Fix: {e.hint}</p>}
       {e.resolved&&<p className="maintHint">Resolved {when(e.resolvedAt)}{e.resolvedBy?' by '+e.resolvedBy:''}</p>}
      </div>
      {canEdit&&<button className="ftBtn small" disabled={Boolean(busy)} onClick={()=>setResolved([e.id],!e.resolved)} aria-label={(e.resolved?'Reopen: ':'Mark resolved: ')+e.message}>
       {e.resolved?<><Undo2 size={14}/> Reopen</>:<><Check size={14}/> Resolved</>}
      </button>}
     </article>;
    })}
   </div>
  </>:<div className="maintList">
   {!reports&&<p className="ftEmpty">Loading reports…</p>}
   {reports&&!reports.length&&<p className="ftEmpty">No stress tests yet. Start one from a printer card with the <b>Stress test</b> button.</p>}
   {reports?.map(r=><button key={r.id} type="button" className="testRow" onClick={async()=>{try{setOpenReport(await api('/stress-tests/'+r.id))}catch(e){setErr(e.message)}}}>
    <StatusPill status={r.verdict||r.status}/>
    <span className="testRowMain"><strong>{r.printerName}</strong><small>{when(r.startedAt)} · {secs(r.durationSec)} · {r.steps.filter(s=>!['skipped','pending'].includes(s.status)).map(s=>s.label+': '+(VERDICT_LABEL[s.status]||s.status)).join(' · ')}</small></span>
    <ChevronRight size={16}/>
   </button>)}
  </div>}
  {openReport&&<div className="modalBackdrop" onClick={e=>{if(e.target===e.currentTarget)setOpenReport(null)}}>
   <div className="modalCard ftModal" role="dialog" aria-modal="true" aria-label={'Stress test report for '+openReport.printerName}>
    <div className="ftModalHead"><div><h2>Stress test report</h2><p>{openReport.printerName} · {when(openReport.startedAt)}</p></div><button className="iconButton" aria-label="Close" onClick={()=>setOpenReport(null)}><X size={18}/></button></div>
    <div className="ftModalBody"><StressReport job={openReport}/></div>
   </div>
  </div>}
 </section>;
}

// ---- Stress test ---------------------------------------------------------------
export function StressTestModal({p,onClose,canControl,preset}){
 const isBambu=p.type==='bambu';
 const [mode,setMode]=useState(isBambu?'full':preset==='bed'?'bed':preset==='level'?'live':'full');
 const bedOnly=mode==='bed'&&!isBambu;
 const liveMode=mode==='live'&&!isBambu;
 const [state,setState]=useState(null);
 const [err,setErr]=useState('');
 const [view,setView]=useState('setup');
 const [opts,setOpts]=useState({axes:!bedOnly&&!isBambu,temps:!bedOnly,mesh:isBambu?'off':'probe',nozzleTarget:200,bedTarget:60,heatBed:true,meshBedTemp:60});
 const [confirmed,setConfirmed]=useState(false);
 const [busy,setBusy]=useState(false);
 // What actually gets sent: "Bed level only" ignores the movement and heater choices
 const meshMode=bedOnly&&opts.mesh==='off'?'probe':opts.mesh;
 const eff=bedOnly
  ?{axes:false,temps:false,mesh:meshMode,meshBedTemp:meshMode==='probe'&&opts.heatBed?opts.meshBedTemp:0}
  :{axes:opts.axes,temps:opts.temps,mesh:opts.mesh,nozzleTarget:opts.nozzleTarget,bedTarget:opts.bedTarget,meshBedTemp:0};
 const job=state?.job;
 const running=state?.running;

 async function load(){
  try{
   const s=await api('/printers/'+p.id+'/stress-test');
   setState(s);
   if(s.running)setView('run');
  }catch(e){setErr(e.message)}
 }
 useEffect(()=>{load()},[p.id]);
 // A levelling session in progress: open straight into it
 useEffect(()=>{if(isBambu)return;api('/printers/'+p.id+'/level').then(r=>{if(r.session&&!['stopped','error'].includes(r.session.state))setMode('live')}).catch(()=>{})},[p.id]);
 useEffect(()=>{
  if(!running)return;
  const t=setInterval(load,1500);
  return()=>clearInterval(t);
 },[running,p.id]);
 useEffect(()=>{
  const onKey=e=>{if(e.key==='Escape')onClose()};
  window.addEventListener('keydown',onKey);
  return()=>window.removeEventListener('keydown',onKey);
 },[onClose]);

 async function start(){
  setBusy(true);setErr('');
  try{
   await api('/printers/'+p.id+'/stress-test',{method:'POST',body:JSON.stringify({...eff,confirm:true})});
   setView('run');setConfirmed(false);
   await load();
  }catch(e){setErr(e.message)}finally{setBusy(false)}
 }
 async function stop(){
  try{await api('/printers/'+p.id+'/stress-test/cancel',{method:'POST'});await load()}catch(e){setErr(e.message)}
 }
 async function emergency(){
  if(!confirm('EMERGENCY STOP '+p.name+'? Klipper shuts down at once and needs a FIRMWARE_RESTART afterwards.'))return;
  try{await stop();await api('/printers/'+p.id+'/control',{method:'POST',body:JSON.stringify({action:'emergency_stop'})})}catch(e){setErr(e.message)}
 }
 const busyPrinter=['printing','paused','runout'].includes(p.status);
 const offline=!p.connected;
 const nothing=!eff.axes&&!eff.temps&&eff.mesh==='off';
 const moves=eff.axes||eff.mesh==='probe';
 const heats=eff.temps||eff.meshBedTemp>0;

 return <div className="modalBackdrop" onClick={e=>{if(e.target===e.currentTarget&&!busy)onClose()}}>
  <div className="modalCard ftModal" role="dialog" aria-modal="true" aria-labelledby="stress-title">
   <div className="ftModalHead">
    <div><h2 id="stress-title">{liveMode?<><Crosshair size={18}/> Live bed levelling</>:bedOnly?<><Grid3x3 size={18}/> Bed level check</>:<><Activity size={18}/> Stress test</>}</h2><p>{p.name}{p.host?' · '+p.host:''}</p></div>
    <button className="iconButton" aria-label="Close" onClick={onClose}><X size={18}/></button>
   </div>
   {job&&!running&&!liveMode&&<nav className="ftTabs inModal" aria-label="Stress test">
    <button className={view==='setup'?'active':''} onClick={()=>setView('setup')}><Play size={14}/> New test</button>
    <button className={view!=='setup'?'active':''} onClick={()=>setView('run')}><History size={14}/> Last report</button>
   </nav>}
   <div className="ftModalBody">
    {err&&<div className="ftNotice is-error" role="alert">{err}</div>}
    {!state&&!err&&<p className="ftEmpty">Loading…</p>}
    {!isBambu&&!running&&(liveMode||view==='setup')&&<div className="stressMode is-three" role="radiogroup" aria-label="Test type">
     <button type="button" role="radio" aria-checked={mode==='full'} className={mode==='full'?'active':''} onClick={()=>setMode('full')}><Activity size={15}/> Full stress test</button>
     <button type="button" role="radio" aria-checked={mode==='bed'} className={mode==='bed'?'active':''} onClick={()=>setMode('bed')}><Grid3x3 size={15}/> Bed level only</button>
     <button type="button" role="radio" aria-checked={liveMode} className={liveMode?'active':''} onClick={()=>setMode('live')}><Crosshair size={15}/> Live levelling</button>
    </div>}
    {liveMode&&!running&&<LiveLevelling p={p} canControl={canControl}/>}
    {state&&view==='setup'&&!running&&!liveMode&&<>
     <p className="ftLead">{isBambu?<>Heats the nozzle and bed, measures how long they take to reach the target and how steady they stay, and grades each <b>pass</b>, <b>check</b> or <b>fail</b>.</>:bedOnly?<>Probes the bed and shows every point as a height map, so you can see which corner is high or low. Flatness up to <b>{state.limits.meshRangeMm.pass} mm</b> passes. Nothing else is tested.</>:<>Checks the motion system, the heaters and the bed level, and grades each part <b>pass</b>, <b>check</b> or <b>fail</b>.</>}</p>
     {isBambu&&<div className="ftNotice">Bambu Lab printers don’t share axis positions or the bed mesh over the local network, so only the <b>heater test</b> can run. Use the printer’s own calibration for motion and bed levelling.</div>}
     {bedOnly?<fieldset className="stressOptions">
      <legend>Bed level</legend>
      <div className="stressOpt"><span><Grid3x3 size={16}/><strong>Mesh</strong><small>{meshMode==='probe'?'Homes, then probes every point of the bed':'Reads the mesh already saved on the printer'}</small></span>
       <select aria-label="Bed level source" value={meshMode} onChange={e=>setOpts(o=>({...o,mesh:e.target.value}))}>
        <option value="probe">Probe a new mesh</option><option value="saved">Use the saved mesh (no movement)</option>
       </select></div>
      {meshMode==='probe'&&<label className="stressOpt"><input type="checkbox" checked={opts.heatBed} onChange={e=>setOpts(o=>({...o,heatBed:e.target.checked}))}/>
       <span><Thermometer size={16}/><strong>Heat the bed first</strong><small>A warm bed expands, so probing at printing temperature matches your prints</small></span></label>}
      {meshMode==='probe'&&opts.heatBed&&<div className="stressTargets">
       <label>Bed °C<input type="number" min="40" max="100" value={opts.meshBedTemp} onChange={e=>setOpts(o=>({...o,meshBedTemp:Number(e.target.value)}))}/></label>
      </div>}
     </fieldset>:<fieldset className="stressOptions">
      <legend>What to test</legend>
      {!isBambu&&<label className="stressOpt"><input type="checkbox" checked={opts.axes} onChange={e=>setOpts(o=>({...o,axes:e.target.checked}))}/>
       <span><Move size={16}/><strong>X / Y / Z movement</strong><small>Homes all axes, moves each across its full range, checks endstops</small></span></label>}
      <label className="stressOpt"><input type="checkbox" checked={opts.temps} onChange={e=>setOpts(o=>({...o,temps:e.target.checked}))}/>
       <span><Thermometer size={16}/><strong>Hotend &amp; bed temperature</strong><small>Time to reach target, then {state.limits.settleSec?`settles ${state.limits.settleSec} s and `:''}holds {state.limits.holdSec} s to measure stability</small></span></label>
      {opts.temps&&<div className="stressTargets">
       <label>Nozzle °C<input type="number" min="150" max="260" value={opts.nozzleTarget} onChange={e=>setOpts(o=>({...o,nozzleTarget:Number(e.target.value)}))}/></label>
       <label>Bed °C<input type="number" min="40" max="100" value={opts.bedTarget} onChange={e=>setOpts(o=>({...o,bedTarget:Number(e.target.value)}))}/></label>
      </div>}
      {!isBambu&&<div className="stressOpt"><span><Grid3x3 size={16}/><strong>Bed level</strong><small>Shows the mesh as a height map so high and low spots are easy to see</small></span>
       <select aria-label="Bed level test" value={opts.mesh} onChange={e=>setOpts(o=>({...o,mesh:e.target.value}))}>
        <option value="probe">Probe a new mesh</option><option value="saved">Use the saved mesh (no movement)</option><option value="off">Skip</option>
       </select></div>}
     </fieldset>}
     <div className="stressThresholds">
      <strong>Pass / check / fail limits</strong>
      {!bedOnly&&<>{!isBambu&&<span>Homing ≤ {state.limits.homeSec.pass} s / {state.limits.homeSec.warn} s</span>}
      <span>Nozzle heat-up ≤ {state.limits.nozzleHeatSec.pass} s / {state.limits.nozzleHeatSec.warn} s</span>
      <span>Bed heat-up ≤ {state.limits.bedHeatSec.pass} s / {state.limits.bedHeatSec.warn} s</span>
      <span>Temperature stability ±{state.limits.tempStabilityC.pass} °C / ±{state.limits.tempStabilityC.warn} °C</span></>}
      {!isBambu&&<span>Bed flatness ≤ {state.limits.meshRangeMm.pass} mm / {state.limits.meshRangeMm.warn} mm</span>}
     </div>
     {(moves||heats)&&<div className="stressWarning" role="note">
      <ShieldAlert size={18}/>
      <div><strong>The printer will {[moves&&'move',heats&&'heat up'].filter(Boolean).join(' and ')}.</strong>
       <span>Clear the bed and the gantry path, keep hands away, and stay near the printer. Heaters are switched off when the test ends or is stopped.</span></div>
     </div>}
     {!canControl?<div className="ftNotice">You have view-only access to this printer.</div>
      :busyPrinter?<div className="ftNotice">The printer is {p.status}. Finish or cancel the job first.</div>
      :offline?<div className="ftNotice">The printer is offline.</div>:<>
      {(moves||heats)&&<label className="stressConfirm"><input type="checkbox" checked={confirmed} onChange={e=>setConfirmed(e.target.checked)}/> The bed is clear and I am near the printer</label>}
      <div className="ftActions">
       <button className="ftBtn" onClick={onClose}>Cancel</button>
       <button className="ftBtn primary" disabled={busy||nothing||((moves||heats)&&!confirmed)} onClick={start}><Play size={15}/>{busy?'Starting…':eff.mesh!=='off'&&!eff.axes&&!eff.temps?'Check bed level':'Start stress test'}</button>
      </div>
     </>}
    </>}
    {state&&view!=='setup'&&job&&!liveMode&&<>
     {running&&<div className="stressRunBar">
      <span><RefreshCw size={15} className="spin"/> Test running — started {ago(job.startedAt)}</span>
      <div><button className="ftBtn" onClick={stop} disabled={job.cancelRequested}><Square size={14}/>{job.cancelRequested?'Stopping after this step…':'Stop test'}</button>
       <button className="ftBtn danger" onClick={emergency}><ShieldAlert size={14}/> Emergency stop</button></div>
     </div>}
     <StressReport job={job}/>
    </>}
   </div>
  </div>
 </div>;
}

export function StressReport({job}){
 const s=k=>job.steps.find(x=>x.key===k);
 const groups=[
  ['axes','X / Y / Z movement',Move,['home','travel','endstops']],
  ['temps','Temperature',Thermometer,['temps']],
  ['mesh','Bed level',Grid3x3,['mesh']]
 ].filter(([, , ,keys])=>keys.some(k=>s(k)));
 const temps=s('temps')?.metrics;
 const travel=s('travel')?.metrics;
 const mesh=s('mesh')?.metrics;
 const live=job.live;
 return <div className="stressReport">
  <div className={'stressVerdict is-'+(job.verdict||'running')}>
   <StatusPill status={job.verdict||'running'}/>
   <div><strong>{job.verdict==='pass'?'All checks passed':job.verdict==='warn'?'Passed, with items to check':job.verdict==='fail'?'Problems found':job.verdict==='cancelled'?'Test stopped':'Testing…'}</strong>
    <small>{when(job.startedAt)}{job.durationSec?` · took ${secs(job.durationSec)}`:''}{job.error&&job.verdict!=='cancelled'?' · '+job.error:''}</small></div>
  </div>
  {s('preflight')?.status==='fail'&&<p className="ftNotice is-error">{s('preflight').detail}</p>}
  {groups.map(([key,title,Icon,keys])=><section key={key} className="stressGroup">
   <h3><Icon size={16}/>{title}</h3>
   <ul className="stressSteps">
    {keys.map(s).filter(Boolean).map(st=><li key={st.key}><StatusPill status={st.status}/><span><strong>{st.label}</strong><small>{st.detail||(st.status==='pending'?'Waiting':'')}</small></span></li>)}
   </ul>
   {key==='axes'&&travel?.moves?.length>0&&<table className="ftTable">
    <caption>Travel moves</caption>
    <thead><tr><th>Move</th><th>Distance</th><th>Time</th><th>Expected</th><th>Result</th></tr></thead>
    <tbody>{travel.moves.map((m,i)=><tr key={i}><td>{m.label}</td><td>{m.distance} mm</td><td>{m.seconds} s</td><td>{m.expected==null?'—':'≤ '+m.expected+' s'}</td><td><StatusPill status={m.status}/></td></tr>)}</tbody>
   </table>}
   {key==='temps'&&(temps||live)&&<div className="tempCharts">
    {['nozzle','bed'].map(h=>{
     const m=temps?.[h], l=live?.[h];
     const samples=m?.samples||l?.samples||[];
     const target=m?.target??l?.target;
     return <div key={h} className="tempChart">
      <div className="tempChartHead"><strong>{h==='nozzle'?'Nozzle':'Bed'}</strong>{m?<StatusPill status={m.status}/>:l&&<span className="tempNow"><Flame size={13}/>{l.current??'—'}°C → {target}°C · {l.power??0}% power</span>}</div>
      <TempChart samples={samples} target={target}/>
      {m&&<dl className="tempFacts">
       <div><dt>Time to {m.target}°C</dt><dd>{m.reachedSec==null?'Not reached':secs(m.reachedSec)} <StatusPill status={m.timeStatus}/></dd></div>
       <div><dt title={m.holdSec?`Largest drift from target over ${m.holdSec} s, after a ${m.settleSec} s settle`:undefined}>Stability</dt><dd>{m.maxDeviation==null?'—':'±'+m.maxDeviation+' °C'} <StatusPill status={m.stableStatus}/></dd></div>
       {m.overshoot!=null&&<div><dt>Overshoot</dt><dd>{m.overshoot>0?'+'+m.overshoot+' °C':'None'}</dd></div>}
       <div><dt>Heat rate</dt><dd>{m.rate==null?'—':m.rate+' °C/min'}</dd></div>
      </dl>}
     </div>;
    })}
   </div>}
   {key==='mesh'&&mesh?.matrix&&<BedMeshHeatmap mesh={mesh}/>}
  </section>)}
 </div>;
}

function TempChart({samples,target}){
 const [hover,setHover]=useState(null);
 const W=320,H=120,P={l:34,r:8,t:8,b:20};
 if(!samples.length)return <div className="tempChartEmpty">Waiting for readings…</div>;
 const tMax=Math.max(30,samples[samples.length-1][0]);
 const vals=samples.map(x=>x[1]).concat(target||0);
 const vMin=Math.floor(Math.min(...vals)/10)*10,vMax=Math.ceil((Math.max(...vals)+5)/10)*10;
 const x=t=>P.l+(t/tMax)*(W-P.l-P.r), y=v=>P.t+(1-(v-vMin)/(vMax-vMin||1))*(H-P.t-P.b);
 const path=samples.map(([t,v],i)=>(i?'L':'M')+x(t).toFixed(1)+' '+y(v).toFixed(1)).join(' ');
 const pick=e=>{
  const r=e.currentTarget.getBoundingClientRect();
  const t=((e.clientX-r.left)/r.width*W-P.l)/(W-P.l-P.r)*tMax;
  let best=samples[0];for(const s of samples)if(Math.abs(s[0]-t)<Math.abs(best[0]-t))best=s;
  setHover(best);
 };
 return <div className="tempChartWrap">
  <svg viewBox={`0 0 ${W} ${H}`} role="img" aria-label={`Temperature over ${Math.round(tMax)} seconds, target ${target}°C, last reading ${samples[samples.length-1][1]}°C`} onMouseMove={pick} onMouseLeave={()=>setHover(null)}>
   {[vMin,(vMin+vMax)/2,vMax].map(v=><g key={v}><line className="tcGrid" x1={P.l} x2={W-P.r} y1={y(v)} y2={y(v)}/><text className="tcAxis" x={P.l-5} y={y(v)+3} textAnchor="end">{Math.round(v)}°</text></g>)}
   <text className="tcAxis" x={P.l} y={H-5}>0 s</text><text className="tcAxis" x={W-P.r} y={H-5} textAnchor="end">{Math.round(tMax)} s</text>
   {target>0&&<><line className="tcTarget" x1={P.l} x2={W-P.r} y1={y(target)} y2={y(target)}/><text className="tcAxis" x={W-P.r} y={y(target)-4} textAnchor="end">target {target}°</text></>}
   <path className="tcLine" d={path}/>
   {hover&&<><line className="tcCross" x1={x(hover[0])} x2={x(hover[0])} y1={P.t} y2={H-P.b}/><circle className="tcDot" cx={x(hover[0])} cy={y(hover[1])} r="4"/></>}
  </svg>
  <div className="tcReadout" aria-live="polite">{hover?`${hover[0]} s: ${hover[1]}°C`:' '}</div>
 </div>;
}

// Digital bed-level map: every probe point with its height, coloured by how far it
// sits above (red) or below (blue) the bed average. Back of the bed at the top.
export function BedMeshHeatmap({mesh}){
 const [hover,setHover]=useState(null);
 const rows=[...mesh.matrix.map((r,y)=>({r,y}))].reverse();
 const scale=Math.max(0.05,...mesh.matrix.flat().map(v=>Math.abs(v-mesh.mean)));
 const xs=i=>mesh.meshMin&&mesh.meshMax&&mesh.cols>1?Math.round(mesh.meshMin[0]+(mesh.meshMax[0]-mesh.meshMin[0])*i/(mesh.cols-1)):null;
 const ys=i=>mesh.meshMin&&mesh.meshMax&&mesh.rows>1?Math.round(mesh.meshMin[1]+(mesh.meshMax[1]-mesh.meshMin[1])*i/(mesh.rows-1)):null;
 const status=mesh.range<=0.25?'pass':mesh.range<=0.5?'warn':'fail';
 const cell=(v,x,y)=>{
  const d=v-mesh.mean, k=Math.min(1,Math.abs(d)/scale);
  const strong=k>0.55;
  const isLow=mesh.lowest&&mesh.lowest.x===x&&mesh.lowest.y===y, isHigh=mesh.highest&&mesh.highest.x===x&&mesh.highest.y===y;
  return <div key={x} className={'meshCell'+(strong?' is-strong':'')+(isLow||isHigh?' is-extreme':'')} role="gridcell" tabIndex={0}
   style={{'--k':Math.round(k*100)+'%','--pole':d>=0?'var(--mesh-high)':'var(--mesh-low)'}}
   aria-label={`X ${xs(x)??x+1}, Y ${ys(y)??y+1}: ${v.toFixed(3)} mm`}
   onMouseEnter={()=>setHover({v,x,y,d})} onFocus={()=>setHover({v,x,y,d})} onMouseLeave={()=>setHover(null)}>
   {(v>0?'+':'')+v.toFixed(mesh.cols>9?2:3)}{isHigh&&<i>▲</i>}{isLow&&<i>▼</i>}
  </div>;
 };
 return <div className="meshWrap">
  <div className="meshStats">
   <div className={'meshBig is-'+status}><span>Bed flatness</span><strong>{mesh.range.toFixed(3)}<small> mm</small></strong><StatusPill status={status}/></div>
   <dl>
    <div><dt>Highest</dt><dd>+{mesh.max.toFixed(3)} mm</dd></div>
    <div><dt>Lowest</dt><dd>{mesh.min.toFixed(3)} mm</dd></div>
    <div><dt>Average</dt><dd>{mesh.mean.toFixed(3)} mm</dd></div>
    <div><dt>Points</dt><dd>{mesh.cols} × {mesh.rows}{mesh.profile?` · ${mesh.profile}`:''}</dd></div>
   </dl>
  </div>
  <div className="meshFrame">
   <span className="meshSide top">Back</span>
   <span className="meshSide left">Left</span>
   <div className="meshGrid" role="grid" aria-label="Bed mesh heights in millimetres, back of the bed at the top" style={{gridTemplateColumns:`repeat(${mesh.cols},minmax(0,1fr))`}} onMouseLeave={()=>setHover(null)}>
    {rows.map(({r,y})=><div key={y} role="row" style={{display:'contents'}}>{r.map((v,x)=>cell(v,x,y))}</div>)}
   </div>
   <span className="meshSide right">Right</span>
   <span className="meshSide bottom">Front</span>
  </div>
  <div className="meshLegend">
   <span>Low −{scale.toFixed(2)}</span><i aria-hidden="true"/><span>+{scale.toFixed(2)} High</span>
   <small>mm from the average · ▲ highest · ▼ lowest</small>
  </div>
  <div className="tcReadout" aria-live="polite">{hover?`X ${xs(hover.x)??hover.x+1} mm, Y ${ys(hover.y)??hover.y+1} mm: ${hover.v.toFixed(3)} mm (${hover.d>=0?'+':''}${hover.d.toFixed(3)} from average)`:'Point at a cell to see its position'}</div>
  {mesh.advice?.length>0&&<ul className="meshAdvice">{mesh.advice.map(a=><li key={a}>{a[0].toUpperCase()+a.slice(1)} — adjust that corner’s levelling knob/screw, then test again.</li>)}</ul>}
 </div>;
}

// ---- LAN discovery / add printers -----------------------------------------------
export function AddPrintersPage({isLocal,isAdmin,user,onAdded,printerCount}){
 const [scan,setScan]=useState(null);
 const [err,setErr]=useState('');
 const [form,setForm]=useState({}); // per found printer: {name, serial, accessCode}
 const [adding,setAdding]=useState('');
 const [added,setAdded]=useState({});
 const [cardErr,setCardErr]=useState({});
 const [manual,setManual]=useState({type:'moonraker',host:'',port:'',serial:'',accessCode:'',name:''});
 const [probe,setProbe]=useState(null);
 const [probing,setProbing]=useState(false);
 const [manualErr,setManualErr]=useState('');
 const timer=useRef(null);

 async function poll(){
  try{
   const s=await api('/discovery');
   setScan(s);
   if(s.status==='scanning')timer.current=setTimeout(poll,1200);
  }catch(e){setErr(e.message)}
 }
 async function startScan(force){
  clearTimeout(timer.current);setErr('');
  try{setScan(await api('/discovery/scan',{method:'POST',body:JSON.stringify({force})}));timer.current=setTimeout(poll,800)}catch(e){setErr(e.message)}
 }
 // In LAN mode the scan starts by itself
 useEffect(()=>{
  if(isLocal)startScan(false);else poll();
  return()=>clearTimeout(timer.current);
 },[isLocal]);

 const keyOf=f=>f.host+':'+f.port;
 const val=(f,k,dflt='')=>form[keyOf(f)]?.[k]??dflt;
 const setVal=(f,k,v)=>setForm(x=>({...x,[keyOf(f)]:{...x[keyOf(f)],[k]:v}}));

 async function add(f){
  const key=keyOf(f);
  setAdding(key);setErr('');setCardErr(x=>({...x,[key]:''}));
  try{
   const body=f.protocol==='bambu'
    ?{type:'bambu',host:f.host,serial:val(f,'serial',f.serial),accessCode:val(f,'accessCode'),model:f.model||f.modelCode||'',name:val(f,'name',defaultName(f))}
    :{host:f.host,port:f.port,name:val(f,'name',defaultName(f))};
   const r=await api('/printers',{method:'POST',body:JSON.stringify(body)});
   setAdded(a=>({...a,[key]:r.printer.name}));
   onAdded?.();
  }catch(e){setCardErr(x=>({...x,[key]:e.message}))}finally{setAdding('')}
 }
 async function check(e){
  e.preventDefault();
  setProbing(true);setProbe(null);setManualErr('');
  try{
   if(manual.type==='bambu'){
    // Bambu: log in with the access code and add straight away
    const r=await api('/printers',{method:'POST',body:JSON.stringify({type:'bambu',host:manual.host.trim(),serial:manual.serial.trim(),accessCode:manual.accessCode.trim(),name:manual.name.trim()})});
    setProbe({host:manual.host.trim(),port:8883,protocol:'bambu',serial:manual.serial.trim().toUpperCase(),state:'connected'});
    setAdded(a=>({...a,[manual.host.trim()+':8883']:r.printer.name}));
    setManual(m=>({...m,accessCode:''}));
    onAdded?.();
   }else{
    setProbe((await api('/discovery/probe',{method:'POST',body:JSON.stringify({host:manual.host.trim(),port:Number(manual.port)||undefined})})).printer);
   }
  }catch(e){setManualErr(e.message)}finally{setProbing(false)}
 }
 const found=scan?.found||[];
 const pct=scan?.total?Math.round(scan.scanned/scan.total*100):0;
 const newOnes=found.filter(f=>!f.added&&!added[keyOf(f)]);
 const bambuFound=found.some(f=>f.protocol==='bambu');

 const card=f=>{
  const key=keyOf(f);
  const done=added[key]||f.added;
  const isBambu=f.protocol==='bambu';
  return <article key={key} className={'discCard'+(done?' is-added':'')+(isBambu?' is-bambu':'')}>
   <span className="discIcon"><Printer size={18}/></span>
   <div className="discInfo">
    <strong>{f.host}{!isBambu&&<small>:{f.port}</small>}<span className={'discBrand '+(isBambu?'bambu':'klipper')}>{isBambu?'Bambu Lab':'Klipper'}</span></strong>
    {isBambu
     ?<><span>{[f.model||f.modelCode||'Bambu Lab printer',f.hostname,f.state].filter(Boolean).join(' · ')}</span><small>{f.serial?'Serial '+f.serial:'Serial not announced: enter it below'}{f.firmware?' · firmware '+f.firmware:''}</small></>
     :<><span>{f.hostname||'Klipper printer'} · {f.state==='ready'?'Ready':f.state}{f.buildVolume?' · '+f.buildVolume:''}</span>
      <small>Moonraker {f.moonrakerVersion||'—'} · Klipper {f.klipperVersion&&f.klipperVersion!=='?'?f.klipperVersion.split('-')[0]:'—'}</small></>}
   </div>
   {done?<span className="discAdded"><Check size={14}/>{added[key]?`Added as ${added[key]}`:f.added.mine?`In your fleet: ${f.added.name}`:'Already in the farm'}</span>
    :<div className={'discAdd'+(isBambu?' bambu':'')}>
     <input aria-label={'Name for '+f.host} placeholder="Name" value={val(f,'name',defaultName(f))} onChange={e=>setVal(f,'name',e.target.value)}/>
     {isBambu&&!f.serial&&<input aria-label={'Serial number for '+f.host} placeholder="Serial number" value={val(f,'serial')} onChange={e=>setVal(f,'serial',e.target.value.toUpperCase())}/>}
     {isBambu&&<input aria-label={'Access code for '+f.host} placeholder="Access code" autoComplete="off" value={val(f,'accessCode')} onChange={e=>setVal(f,'accessCode',e.target.value)}/>}
     <button className="ftBtn primary" disabled={adding===key||(isBambu&&(!val(f,'accessCode')||!(f.serial||val(f,'serial'))))} onClick={()=>add(f)}><Plus size={14}/>{adding===key?(isBambu?'Connecting…':'Adding…'):'Add'}</button>
    </div>}
   {cardErr[key]&&<p className="discCardErr" role="alert">{cardErr[key]}</p>}
  </article>;
 };

 return <section className="ftPage discPage">
  <div className="monitorTitle">
   <div><h1>Add printers</h1><p>{isLocal?'LAN mode: the farm scans your local network for Klipper and Bambu Lab printers':'The farm host scans its local network for Klipper and Bambu Lab printers'}</p></div>
   <button className="ftBtn primary" onClick={()=>startScan(true)} disabled={scan?.status==='scanning'}><Radar size={15} className={scan?.status==='scanning'?'spin':''}/>{scan?.status==='scanning'?'Scanning…':'Scan again'}</button>
  </div>
  {user?.farmId&&<div className="farmIdCard">
   <div><span>Your farm ID</span><strong>{user.farmId}</strong></div>
   <p>{printerCount?`${printerCount} printer${printerCount===1?'':'s'} in your fleet.`:'Welcome! Add the printers found below to start monitoring them.'} Sign in with <b>{user.email}</b> to see your fleet.</p>
  </div>}
  {err&&<div className="ftNotice is-error" role="alert">{err}</div>}
  <div className="discStatus">
   {scan?.status==='scanning'?<>
    <div className="discProgress" role="progressbar" aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100} aria-label="Network scan progress"><i style={{width:pct+'%'}}/></div>
    <span>Scanning {scan.subnets?.map(s=>s.prefix).join(', ')} · {scan.scanned} of {scan.total} checks · {found.length} found</span>
   </>:scan?.status==='done'?<span>{scan.error||<>Found <b>{found.length}</b> printer{found.length===1?'':'s'} on {scan.subnets?.map(s=>s.prefix).join(', ')||'the network'}{newOnes.length?<> · <b>{newOnes.length}</b> not added yet</>:''} · {ago(scan.finishedAt)}</>}</span>
   :<span>Not scanned yet. Press <b>Scan again</b> to look for printers.</span>}
  </div>
  {bambuFound&&<BambuHelp/>}
  <div className="discList">
   {found.map(card)}
   {scan?.status==='done'&&!found.length&&!scan.error&&<p className="ftEmpty">No printers answered. Check they are switched on and on the same network, or add one by IP below.</p>}
  </div>
  <form className="discManual" onSubmit={check}>
   <h2><ScanSearch size={16}/> Add by IP address</h2>
   <div className="discTypePick" role="radiogroup" aria-label="Printer type">
    {[['moonraker','Klipper / Moonraker','Neptune 4, Voron, Sovol, Fluidd/Mainsail printers'],['bambu','Bambu Lab','X1, P1, A1, H2 series']].map(([v,label,sub])=>
     <label key={v} className={manual.type===v?'is-active':''}><input type="radio" name="ptype" value={v} aria-label={label} checked={manual.type===v} onChange={()=>{setManual(m=>({...m,type:v}));setProbe(null)}}/><strong>{label}</strong><small>{sub}</small></label>)}
   </div>
   {manual.type==='bambu'&&!bambuFound&&<BambuHelp/>}
   <div className="discManualRow">
    <label>IP address<input required placeholder="e.g. 192.168.1.50" value={manual.host} onChange={e=>setManual(m=>({...m,host:e.target.value}))}/></label>
    {manual.type==='bambu'?<>
     <label className="wide">Serial number<input required placeholder="e.g. 01S00C123456789" value={manual.serial} onChange={e=>setManual(m=>({...m,serial:e.target.value.toUpperCase()}))}/></label>
     <label>Access code<input required autoComplete="off" placeholder="8 characters" value={manual.accessCode} onChange={e=>setManual(m=>({...m,accessCode:e.target.value}))}/></label>
     <label>Name<input placeholder="optional" value={manual.name} onChange={e=>setManual(m=>({...m,name:e.target.value}))}/></label>
    </>:<label>Port<input type="number" min="1" max="65535" placeholder="auto" value={manual.port} onChange={e=>setManual(m=>({...m,port:e.target.value}))}/></label>}
    <button className="ftBtn" disabled={probing||!manual.host.trim()||(manual.type==='bambu'&&(!manual.serial.trim()||!manual.accessCode.trim()))}><Wifi size={14}/>{probing?(manual.type==='bambu'?'Connecting…':'Checking…'):(manual.type==='bambu'?'Connect & add':'Check printer')}</button>
   </div>
   {manualErr&&<div className="ftNotice is-error" role="alert">{manualErr}</div>}
   {probe&&<div className="discList">{card(probe)}</div>}
  </form>
  {!isAdmin&&<p className="ftFoot">Printers you add belong to your account. The farm admin can see every printer.</p>}
 </section>;
}

// Where to find what a Bambu Lab printer needs
function BambuHelp(){
 return <details className="bambuHelp">
  <summary><Info size={15}/> Connecting a Bambu Lab printer: what you need</summary>
  <ol>
   <li><b>Access code:</b> on the printer screen open <b>Settings → WLAN</b> (X1/H2: <b>Settings → Network</b>). The 8-character <b>Access Code</b> is shown there.</li>
   <li><b>Serial number:</b> <b>Settings → Device</b> (or the sticker on the printer). Usually filled in automatically when the printer is found by the scan.</li>
   <li><b>LAN mode:</b> switch on <b>LAN Only Mode</b>. On newer firmware also switch on <b>Developer Mode</b>, or the printer refuses third-party apps.</li>
  </ol>
  <p>The farm then shows live status, progress, temperatures, layers and AMS info, and can pause, resume or stop prints. Starting files, the camera and the bed-level heatmap are not available for Bambu printers.</p>
 </details>;
}
const defaultName=f=>{
 const h=String(f.hostname||'');
 const last=String(f.host).split('.').pop();
 if(f.protocol==='bambu')return (h||('Bambu '+(f.model||'Lab')))+' · '+last;
 return (h&&!/^(mkspi|localhost|raspberrypi)$/i.test(h)?h:'Neptune')+' · '+last;
};

// AMS trays of a Bambu Lab printer: colour, material and % left (low trays flagged)
export function AmsChips({p}){
 const trays=(p.ams||[]).flatMap(u=>u.trays.map(t=>({...t,unit:u.id}))).filter(t=>t.type||t.color);
 if(!trays.length)return null;
 return <span className="amsChips" aria-label="AMS filament">{trays.map(t=><span key={t.unit+'-'+t.id} className={'amsChip'+(t.remain!=null&&t.remain<=15?' is-low':'')} title={'AMS '+(t.unit+1)+' slot '+(t.id+1)+': '+(t.type||'?')+(t.remain!=null?', '+t.remain+'% left':'')}>
  <i style={{background:t.color||'transparent'}}/>{t.type||'?'}{t.remain!=null&&<b>{t.remain}%</b>}
 </span>)}</span>;
}
