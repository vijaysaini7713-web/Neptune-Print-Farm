// Outgoing email (sign-up verification and password reset) over SMTP.
// Configure in .env:
//   SMTP_HOST, SMTP_PORT (465 = TLS, 587 = STARTTLS), SMTP_USER, SMTP_PASS, MAIL_FROM
// With a Gmail address in SMTP_USER and no SMTP_HOST, Gmail's server is used
// (SMTP_PASS must then be a Google "App password", not the normal password).
import nodemailer from 'nodemailer';

export function createMailer({log=console.log}={}){
 const user=process.env.SMTP_USER||'';
 const gmail=/@(gmail|googlemail)\.com$/i.test(user);
 const host=process.env.SMTP_HOST||(gmail?'smtp.gmail.com':'');
 const port=Number(process.env.SMTP_PORT)||(host?465:0);
 const from=process.env.MAIL_FROM||(user?`Neptune Print Farm <${user}>`:'');
 const configured=Boolean(host&&from);
 const transport=configured?nodemailer.createTransport({
  host,port,secure:process.env.SMTP_SECURE?process.env.SMTP_SECURE==='true':port===465,
  auth:user?{user,pass:process.env.SMTP_PASS||''}:undefined,
  // Test servers on this machine may use a self-signed certificate
  tls:{rejectUnauthorized:!/^(127\.0\.0\.1|localhost)$/.test(host)},
  connectionTimeout:15000,greetingTimeout:15000,socketTimeout:20000,
  disableFileAccess:true,disableUrlAccess:true
 }):null;
 let lastError=null;

 async function send({to,subject,text,html}){
  if(!transport)throw Error('Email is not set up on the farm server (SMTP settings missing in .env)');
  try{
   const info=await transport.sendMail({from,to,subject,text,html});
   lastError=null;
   return info;
  }catch(e){
   lastError={message:e.message,at:new Date().toISOString()};
   log(`[Mail Error] ${subject} → ${to}: ${e.message}`);
   throw Error('The email could not be sent: '+e.message);
  }
 }
 const status=()=>({configured,from:configured?from:null,host:host||null,lastError});
 return {send,status,get configured(){return configured}};
}

const esc=s=>String(s).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));

// One simple, readable layout for every farm email
function layout({heading,intro,button,link,after}){
 const text=`${heading}\n\n${intro}\n\n${button}: ${link}\n\n${after}\n\n— Neptune Print Farm`;
 const html=`<!doctype html><html><body style="margin:0;padding:24px;background:#f4f5f7;font-family:Segoe UI,Arial,sans-serif;color:#1f2430">
<table role="presentation" width="100%" style="max-width:520px;margin:0 auto;background:#ffffff;border-radius:12px;padding:28px">
<tr><td>
<p style="margin:0 0 4px;font-size:13px;color:#6b7280">Neptune Print Farm</p>
<h1 style="margin:0 0 16px;font-size:22px">${esc(heading)}</h1>
<p style="margin:0 0 22px;font-size:15px;line-height:1.5">${esc(intro)}</p>
<p style="margin:0 0 22px"><a href="${esc(link)}" style="display:inline-block;background:#2563eb;color:#ffffff;text-decoration:none;padding:12px 22px;border-radius:8px;font-weight:600">${esc(button)}</a></p>
<p style="margin:0 0 8px;font-size:13px;color:#6b7280">If the button doesn't work, copy this link into your browser:</p>
<p style="margin:0 0 22px;font-size:13px;word-break:break-all"><a href="${esc(link)}" style="color:#2563eb">${esc(link)}</a></p>
<p style="margin:0;font-size:13px;color:#6b7280">${esc(after)}</p>
</td></tr></table></body></html>`;
 return {text,html};
}

export const verifyEmail=({name,link,hours})=>({subject:'Verify your email for Neptune Print Farm',...layout({
 heading:`Hi ${name}, confirm your email`,
 intro:'Thanks for creating an account. Confirm this is your email address to finish signing up. You can sign in after that.',
 button:'Verify email',link,
 after:`This link works for ${hours} hours. If you didn't create an account, ignore this email.`})});

export const resetEmail=({name,link,minutes})=>({subject:'Reset your Neptune Print Farm password',...layout({
 heading:`Hi ${name}, reset your password`,
 intro:'Someone asked to reset the password for this account. Choose a new password with the button below.',
 button:'Choose a new password',link,
 after:`This link works for ${minutes} minutes and only once. If you didn't ask for this, ignore this email: your password stays the same.`})});

export const testEmail=({link})=>({subject:'Test email from Neptune Print Farm',...layout({
 heading:'Email is working',
 intro:'The farm server can send email. Sign-up verification and password reset emails will arrive like this one.',
 button:'Open the dashboard',link,
 after:'You received this because a super admin sent a test email.'})});
