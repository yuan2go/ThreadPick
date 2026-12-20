export function targetOf(value) {
  const s=value.trim();
  if (!s) return null;
  if (/^[a-zA-Z0-9_-]{1,150}$/.test(s)) return {id:s,url:'https://chatgpt.com/c/'+s,share:false};
  try {
    const u=new URL(s),m=u.pathname.match(/\/(c|share|conversation|chat|thread)\/([a-zA-Z0-9_-]{1,150})\/?$/);
    if(!m||u.username||u.password||!/^https:\/\/(?:(?:www\.)?chatgpt\.com|chat\.openai\.com)$/.test(u.origin))return null;
    return {id:m[2],url:u.origin+u.pathname,share:m[1]==='share'};
  }catch{return null}
}
export function basename(title,id) {
  let name=Array.from(title.replace(/[\\/:*?"<>|\u0000-\u001f]/g,'_').trim()).slice(0,80).join('').replace(/[. ]+$/,'');
  return (name||'ChatGPT')+'_'+id.slice(0,8);
}
