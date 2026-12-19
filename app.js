"use strict";
const $ = id => document.getElementById(id);
const all = selector => [...document.querySelectorAll(selector)];
const demo = new URLSearchParams(location.search).get("demo") === "1";
// Keep the page during brief gaps, but never carry a press across one.
const INPUT_MS = 220, MANUAL_TIMEOUT_MS = 10000;
const names = ["待机","目标对准","接近目标","到达目标","重新定位","故障锁定","抓取中","搜索目标","手动遥控"];
let saved, socket, retry, last = 0, status, ticket, seq = 0, active = false;
let held, pending, message = "", messageUntil = 0, scanning, reconnect = true;
let waitingStop = false, manualSince = 0, stale = false;
const note = (text, ms=2500) => { message = text; messageUntil = Date.now()+ms; };
const encode = buf => btoa(String.fromCharCode(...new Uint8Array(buf)));
const db = () => new Promise((resolve, reject) => {
  const req = indexedDB.open("lawn-robot-control-v2",1);
  req.onupgradeneeded = () => req.result.createObjectStore("keys");
  req.onsuccess = () => resolve(req.result);
  req.onerror = () => reject(req.error);
});
async function identity(value) {
  const storage = await db();
  try {
    return await new Promise((resolve,reject) => {
      const tx = storage.transaction("keys", value === undefined ? "readonly" : "readwrite");
      const entries = tx.objectStore("keys");
      const req = value === undefined ? entries.get("device") :
        value === null ? entries.delete("device") : entries.put(value,"device");
      tx.oncomplete = () => resolve(req.result);
      tx.onabort = () => reject(tx.error);
    });
  } finally { storage.close(); }
}
function show(screen, title, caption, metric, hint, warn=false) {
  for (const id of ["pair","home","drive","lost"]) $(id).hidden = screen !== id;
  $("title").textContent = title;
  $("caption").textContent = caption;
  $("metric").textContent = metric;
  const recent = Date.now() < messageUntil;
  $("message").textContent = recent && !warn ? message : hint;
  $("message").classList.toggle("alert",warn || recent);
}
function connection(label, on=false) {
  $("link").textContent = label;
  $("link").classList.toggle("on",on);
}
function showPair(hint="请让香橙派连接本机热点，再输入车端信息。") {
  connection("未连接");
  show("pair","配对机器人","设备连接","首次连接",""+hint);
  $("note").textContent = "仅限局域网控制 · 授权后自动连接";
}
function paint() {
  const s = status;
  if (!s) return;
  const simulated = demo || s.mode === "simulation";
  connection(simulated ? "模拟模式" : "已连接",true);
  $("note").textContent = simulated ? "模拟体验 · 未连接真实机器人" : "仅限局域网 · 断联后无法通过网页停车";
  $("exitDemo").hidden = !demo;
  let n = s.state, idle = n===0, fault = n===5, grab = n===6;
  let ready = (s.flags & 1) && (s.flags & 16);
  const paused = active && (stale || (s.mine && ["pausing","paused"].includes(s.phase)));
  let manual = !paused && s.mine && s.phase==="ready" && n===8;
  let moving = s.auto || [1,2,3,4,7].includes(n);
  let probe = s.mode === "probe";
  let can = !probe && n!==null && !s.busy && !fault && !grab && !s.pending && !waitingStop && (s.flags & 16);
  const volts = Number.isFinite(s.voltage) ? s.voltage.toFixed(1)+" V" : "";
  const mode = manual ? (held ? "手动遥控" : "当前模式") :
    grab && (s.flags & 2) ? "手动遥控" : moving || grab ? "自动导航" : "底盘状态";
  let title = names[n] || "状态未知", hint = "点击「开始」或「自动导航」启动清扫。";
  if (moving) hint = "自动清扫中，关闭网页后仍将继续运行。";
  if (s.auto && idle) title = "正在启动";
  if (s.mine && !grab && !manual) {
    title = s.phase==="pickup" ? "确认抓取" : "正在停车";
    hint = "等待底盘停稳并确认遥控权限。";
  }
  if (manual) {
    const dir = {forward:"前进",back:"后退",left:"左转",right:"右转"};
    title = held ? dir[held.dir] : "手动遥控";
    hint = ready && !held && s.neutral ? "底盘已停稳，可以抓取垃圾。" : "松开方向键，等底盘停稳后可抓取。";
  }
  if (s.busy && !s.mine) hint = "其他页面正在遥控，你仍可按停止。";
  if (grab) hint = (s.flags & 2) && !s.mine ? "本次抓取完成后待机。按停止将锁定故障。" : "正在抓取，按停止将中断抓取并锁定故障。";
  if (idle && !ready && !s.mine) { title="等待就绪"; hint="正在确认停车和机械臂信号。"; }
  if (idle && ready && !s.camera && !s.mine) hint="视觉尚未就绪，可进入手动遥控。";
  if (s.problem && !grab) hint = s.problem;
  if (paused && !grab) {
    title = "遥控暂停";
    hint = stale ? "车况更新延迟，请松开方向键，等待连接恢复。" : "正在确认停车，恢复后请重新按方向键。";
  }
  if (stale) connection("等待车况");
  if (!s.auto && !grab && moving && !s.mine) hint="导航未接管，请先按停止并确认底盘状态。";
  if (waitingStop || s.pending) { title="正在停车"; hint="停止请求已发出，等待底盘确认。"; }
  if (fault) hint = s.flags&8 ? "抓取中断，底盘已锁定。请现场确认机械臂安全并复位 F407。" : "底盘故障，请现场检查机械臂与标定。";
  if (n===null) { title="状态未知"; hint="未收到新版底盘回报，请检查串口。"; }
  else if (!(s.flags&16)) hint="底盘尚未标定，行驶已禁用。";
  if (probe) {title="网络已连通"; hint="只读测试 · 已收到 "+s.count+" 次车端回报，无运动权限。";}
  show(active ? "drive":"home",title,probe?"网络测试":mode,
       probe ? "HTTPS / WSS" : [simulated?"模拟设备":"F407",volts].filter(Boolean).join("  ·  "),
       hint, paused || fault || grab || (!probe && n===null) || !!s.problem);
  $("start").disabled = $("auto").disabled = !(can && idle && ready && s.camera && !moving);
  $("manual").disabled = !(can && (idle || s.auto) && !(idle && s.auto));
  all("[data-stop]").forEach(b=>b.disabled=probe);
  all("[data-dir]").forEach(b=>b.disabled=!manual || waitingStop || !!pending || queuedPick);
  $("pick").disabled = !manual || !ready || !s.neutral || !!held || !!pending || queuedPick || waitingStop;
}
function clearHeld() {
  if (held) held.button.classList.remove("held");
  held = null;
}
function clearInput() {
  clearHeld();
  queuedPick = false;
}
function pauseInput() {
  clearInput();
  ticket = null;
  stale = true;
  paint();
}
function home() {
  clearInput();
  active = stale = false;
  pending = null;
  if (location.hash==="#/manual") history.replaceState(null,"","#/home");
}
function leave() {
  if (active) send("RELEASE");
  home();
  paint();
}
function stop() {
  home();
  waitingStop = true;
  send("STOP");
  paint();
}
function release() {
  if (!held) return;
  clearHeld();
  send("NEUTRAL");
  paint();
}
function send(action, direction) {
  const id = ++seq;
  if (action==="PICKUP" || action==="MANUAL") pending = {id,action};
  if (demo) return simulate(action,direction);
  if (!socket || socket.readyState!==WebSocket.OPEN) return offline();
  const urgent = ["STOP","NEUTRAL","RELEASE"].includes(action);
  if (!urgent && !ticket) {
    if(action==="MANUAL") {home(); note("请等待新状态后重试");}
    return;
  }
  if (socket.bufferedAmount>2048 && !urgent) {
    if (!active || action==="MANUAL") return offline();
    if (pending?.id===id) pending=null;
    return pauseInput();
  }
  socket.send(JSON.stringify({action,seq:id,direction,ticket:urgent?null:ticket}));
  if (!urgent) ticket=null;
}
function state(s) {
  const now = performance.now();
  // Timers may be late on a busy phone. Check the gap before accepting data.
  if (active && last && now-last>=MANUAL_TIMEOUT_MS) return offline("遥控已超时，请重新连接并核对车况。");
  if (s.phase!=="ready" || !s.mine || s.version!==status?.version ||
      (last && now-last>=INPUT_MS)) clearInput();
  stale = false;
  last = now;
  status = s;
  ticket = s.ticket;
  if (s.mine) manualSince = 0;
  if (active && !s.mine && (!manualSince || now-manualSince>=MANUAL_TIMEOUT_MS)) home();
  if (waitingStop && !s.pending && (s.state===0 || s.state===5) && stopAck) waitingStop=false;
  if (active && s.mine && !document.hidden) {
    if (queuedPick && s.phase==="ready") {
      queuedPick=false;
      send("PICKUP");
    } else if (held && s.phase==="ready") send("DRIVE",held.dir);
    else send("HEARTBEAT");
  }
  paint();
}
let queuedPick = false, stopAck = false, stopId = 0;
function clickedStop(){
  stopAck=false; stopId=seq+1; queuedPick=false; stop();
}
function enter() {
  if (active) return;
  active=true;
  manualSince=performance.now();
  history.pushState(null,"","#/manual");
  send("MANUAL");
  paint();
}
$("manual").onclick=enter;
$("start").onclick=$("auto").onclick=()=>send("AUTO");
$("back").onclick=leave;
$("pick").onclick=()=>{
  if (!demo && performance.now()-last>=INPUT_MS) return pauseInput();
  if (demo || ticket) send("PICKUP");
  else queuedPick=true;
  paint();
};
all("[data-stop]").forEach(b=>{
  b.onpointerdown=e=>{ e.preventDefault(); clickedStop(); };
  b.onclick=e=>{ if (!e.detail) clickedStop(); };
});
all("[data-dir]").forEach(b=>{
  b.oncontextmenu=e=>e.preventDefault();
  b.onpointerdown=e=>{
    e.preventDefault();
    if (!e.isPrimary || e.button!==0 || held) return release();
    if (b.disabled || !active) return;
    if (!demo && performance.now()-last>=INPUT_MS) return pauseInput();
    b.setPointerCapture(e.pointerId);
    held={id:e.pointerId,button:b,dir:b.dataset.dir};
    b.classList.add("held");
    if (demo || ticket) send("DRIVE",held.dir);
    paint();
  };
  b.onpointermove=e=>{
    if (!held || held.id!==e.pointerId) return;
    const r=b.getBoundingClientRect();
    if(e.clientX<r.left||e.clientX>r.right||e.clientY<r.top||e.clientY>r.bottom)release();
  };
  b.onpointerup=b.onpointercancel=b.onlostpointercapture=e=>{
    if (held && e.pointerId===held.id) release();
  };
});
window.addEventListener("pointerdown",e=>{ if(held && held.id!==e.pointerId) release(); },true);
window.addEventListener("blur",release);
window.addEventListener("popstate",leave);
function suspend() {
  if(active) leave();
  stopScan();
  if(!demo && socket) socket.close();
}
document.addEventListener("visibilitychange",()=>document.hidden?suspend():resume());
window.addEventListener("pagehide",suspend);
window.addEventListener("pageshow",e=>{ if(e.persisted)resume(); });

function offline(reason="请检查手机热点、车端证书和浏览器的局域网权限。") {
  home();
  clearTimeout(retry);
  if (socket) { const old=socket; socket=null; old.close(); }
  last=0; status=null; ticket=null;
  waitingStop=false;
  if (!saved) return showPair(reason);
  connection("已断开");
  show("lost","状态未知","连接中断","未收到车况",reason,true);
  if (!document.hidden && reconnect) retry=setTimeout(connect,3000);
}
function resume(){ if(!demo && saved && !socket && reconnect) connect(); }
function connect() {
  clearTimeout(retry);
  if (!saved || document.hidden) return;
  if (socket) {const old=socket;socket=null;old.close();}
  connection("连接中");
  const ws=socket=new WebSocket("wss://"+saved.host+"/v1/control");
  const timeout=setTimeout(()=>{ if(socket===ws && !last)ws.close(); },6000);
  ws.onclose=e=>{
    clearTimeout(timeout);
    if (ws!==socket) return;
    if(e.code===4003){reconnect=false;offline("设备授权已失效，请重新配对。");}
    else offline();
  };
  ws.onmessage=async event=>{
    if (socket!==ws) return;
    try{
      const data=JSON.parse(event.data);
      if (data.type==="challenge" && data.challenge.startsWith("robot-control/v2/")) {
        const sig=await crypto.subtle.sign({name:"ECDSA",hash:"SHA-256"},saved.key,new TextEncoder().encode(data.challenge));
        ws.send(JSON.stringify({id:saved.id,signature:encode(sig)}));
      } else if (data.type==="state") {
        clearTimeout(timeout);
        state(data);
      } else if (data.type==="result") {
        if (data.seq===stopId) stopAck=true;
        if (pending && data.seq===pending.id) {
          if(data.error && pending.action==="MANUAL")home();
          pending=null;
        }
        if (data.error && data.error!=="指令已过期") note(data.error);
        if (data.error==="指令已过期" && !active) note("操作未确认，请重试。");
        paint();
      }
    }catch { ws.close(); }
  };
}
setInterval(()=>{
  if (demo || !socket || !last) return;
  const gap = performance.now()-last;
  if (gap >= (active ? MANUAL_TIMEOUT_MS : 900)) offline("状态已过期，无法确认停车。请在现场检查。");
  else if (active && !stale && gap>=INPUT_MS) pauseInput();
},50);
$("retry").onclick=()=>{reconnect=true;connect();};
$("forget").onclick=async()=>{
  reconnect=false;
  clearTimeout(retry);
  if(socket){const old=socket;socket=null;old.close();}
  $("address").value=saved.host;
  saved=null;
  await identity(null);
  showPair();
};
$("pairForm").onsubmit=async e=>{
  e.preventDefault();
  stopScan();
  $("submit").disabled=true;
  try{
    const entered=$("address").value.trim().toLowerCase();
    if (!/^[a-z0-9-]+(?:\.[a-z0-9-]+)+(?::\d{1,5})?$/.test(entered))return showPair("请仅输入域名和可选端口。");
    const host=entered.includes(":")?entered:entered+":8443";
    const pair=await crypto.subtle.generateKey({name:"ECDSA",namedCurve:"P-256"},false,["sign","verify"]);
    const key=encode(await crypto.subtle.exportKey("spki",pair.publicKey));
    const abort=new AbortController(), timer=setTimeout(()=>abort.abort(),10000);
    const response=await fetch("https://"+host+"/v1/pair",{method:"POST",signal:abort.signal,redirect:"error",
      headers:{"Content-Type":"application/json"},body:JSON.stringify({code:$("code").value,public:key})});
    clearTimeout(timer);
    if(!response.ok)return showPair("配对失败，请核对域名并使用有效的新配对码。");
    const {id}=await response.json();
    if(!id)throw Error();
    const record={host,id,key:pair.privateKey};
    await identity(record);
    saved=record;
    $("code").value="";
    reconnect=true;
    offline("配对成功，正在连接机器人。");
    connect();
  } catch { showPair("连接失败。请检查域名、证书、热点和本地网络权限。"); }
  finally { $("submit").disabled=false; }
};
function stopScan() {
  if(scanning)scanning.getTracks().forEach(t=>t.stop());
  scanning=null;
  $("video").srcObject=null;
  $("video").hidden=true;
  $("scanBtn").lastChild.textContent="扫描配对码";
}
$("scanBtn").onclick=async()=>{
  if(scanning)return stopScan();
  try {
    if(!window.jsQR)await new Promise((resolve,reject)=>{
      const script=document.createElement("script");
      script.src="jsQR.js";script.onload=resolve;script.onerror=reject;document.head.append(script);
    });
    const v=$("video"), c=document.createElement("canvas");
    scanning=await navigator.mediaDevices.getUserMedia({video:{facingMode:"environment"}});
    v.srcObject=scanning;v.hidden=false;await v.play();
    $("scanBtn").lastChild.textContent="关闭扫码";
    const ctx=c.getContext("2d",{willReadFrequently:true});
    function scan() {
      if(!scanning)return;
      c.width=480;c.height=Math.floor(480*v.videoHeight/v.videoWidth);
      ctx.drawImage(v,0,0,c.width,c.height);
      const result=window.jsQR(ctx.getImageData(0,0,c.width,c.height).data,c.width,c.height);
      const fields=result?.data.split("|");
      if(fields?.length===3 && fields[0]==="robot-v2" && /^\d{10}$/.test(fields[2])){
        $("address").value=fields[1];$("code").value=fields[2];stopScan();
        showPair("已读取配对信息，请核对机器人域名。");
      }else setTimeout(scan,160);
    }
    scan();
  } catch { stopScan();showPair("无法使用摄像头，请手动输入配对信息。"); }
};

// The demo never opens a socket or reads a stored device identity.
const mock={mode:"demo",state:0,flags:17,mine:false,neutral:true,camera:true};
let animation;
function simulate(action) {
  if(action==="HEARTBEAT")return;
  pending=null;
  if(action==="STOP"){
    clearTimeout(animation); stopAck=true;
    if(mock.state===6 || mock.state===5){mock.state=5;mock.flags=24;}
    else {mock.state=0;mock.flags=17;}
    mock.mine=false;
  }else if(action==="AUTO")mock.state=7;
  else if(action==="MANUAL"){mock.state=8;mock.mine=true;mock.neutral=true;}
  else if(action==="RELEASE"){mock.mine=false;if(mock.state!==6)mock.state=0;}
  else if(action==="PICKUP"){
    mock.state=6;mock.flags=18;
    animation=setTimeout(()=>{mock.state=mock.mine?8:0;mock.flags=17;simulate("refresh");},3000);
  }else if(action==="DRIVE")mock.neutral=false;
  else if(action==="NEUTRAL")mock.neutral=true;
  mock.phase=mock.state===8?"ready":mock.state===6?"grabbing":"";
  mock.auto=mock.state===7;
  mock.busy=mock.mine;
  status=mock;
  if(waitingStop)waitingStop=false;
  paint();
}
async function init() {
  home();
  if(demo)return simulate("refresh");
  if(!window.isSecureContext || !crypto.subtle)return showPair("请从 HTTPS 站点打开控制页面。");
  try{saved=await identity();}catch{return showPair("无法保存设备授权，请启用浏览器网站存储。");}
  if(saved){offline("正在恢复设备连接。");connect();}
  else showPair();
}
init();
