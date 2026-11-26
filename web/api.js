// Shared fetch helper for the farm API.
export const api=async(url,options={})=>{
 let r;
 try{r=await fetch('/api'+url,{credentials:'same-origin',headers:{'content-type':'application/json'},...options});}
 catch{const e=Error('Could not reach the farm server. Check your connection and try again.');e.status=0;throw e}
 const data=await r.json().catch(()=>({}));
 if(!r.ok){const e=Error(data.error||(r.status===524||r.status===504?'The server took too long to respond. The command may still have run, so check the printer status.':`Request failed (HTTP ${r.status})`));e.status=r.status;e.code=data.code;e.data=data;throw e}
 return data;
};
