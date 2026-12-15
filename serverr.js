// Máy chủ Đại Chiến Công Trường (chỉ cần Node.js 18+, không cần cài thêm gói)
const http=require('http'),fs=require('fs'),path=require('path'),crypto=require('crypto');
const pickGame=()=>{const f=fs.readdirSync(__dirname).filter(x=>/\.html?$/i.test(x));const n=['index.html','Dai_Chien_Cong_Truong_V22.html'].find(x=>f.includes(x))||f[0];if(!n)throw new Error('Không thấy file game .html cạnh server.js');return path.join(__dirname,n);};
const GAME=pickGame(),DB=process.env.DB||path.join(__dirname,'accounts.json');
const ADMIN=(process.env.ADMIN_USER||'').toLowerCase(),ADMIN_KEY=process.env.ADMIN_KEY||'';
let users={};try{users=JSON.parse(fs.readFileSync(DB,'utf8'));}catch(e){if(e.code!=='ENOENT')throw e;}
const save=()=>{fs.writeFileSync(DB+'.tmp',JSON.stringify(users));fs.renameSync(DB+'.tmp',DB);};
// Người đăng ký đầu tiên là Admin (kể cả tài khoản đã có từ trước khi cập nhật)
if(Object.keys(users).length&&!Object.values(users).some(u=>u.admin)){Object.values(users)[0].admin=true;save();}
const sessions=new Map(),rooms=new Map([['chung',{pass:'',max:30,owner:null}]]),tries=new Map();
const hash=(p,salt)=>crypto.scryptSync(p,salt,64).toString('hex');
const BAD=/(đ[ịi]t|l[ồo]n|c[ặa]c|đụ|fuck|shit)(?![\p{L}])/giu;
// Hỏi chờ (long polling) thay cho SSE để chạy được qua đường hầm Cloudflare
const flush=s=>{if(!s.res||!s.q.length)return;const r=s.res;s.res=null;clearTimeout(s.timer);r.end(JSON.stringify(s.q.splice(0)));};
const emit=(s,d)=>{s.q.push(d);if(s.q.length>200)s.q.shift();if(s.res)setImmediate(flush,s);};
const inRoom=r=>[...sessions.values()].filter(s=>s.room===r);
const cast=(r,d,not)=>inRoom(r).forEach(s=>s!==not&&emit(s,d));
function leave(s){const r=s.room;if(!r)return;const me=users[s.key];me.mins=(me.mins||0)+(Date.now()-s.since)/60000;save();s.room=null;cast(r,{t:'left',id:s.id,name:s.name});if(r!=='chung'&&!inRoom(r).length)rooms.delete(r);}
function drop(s){leave(s);if(s.res){s.res.writeHead(401);s.res.end('[]');s.res=null;}sessions.delete(s.token);}
const fail=m=>{throw new Error(m);};
const num=(v,a,b)=>Math.min(b,Math.max(a,Number(v)||0));
const api={
  register(b,ip){
    const name=String(b.name||'').trim(),key=name.toLowerCase(),pass=String(b.pass||'');
    if(!/^[\p{L}\p{N}_]{3,16}$/u.test(name))fail('Tên 3–16 ký tự: chữ, số, _');
    if(pass.length<8)fail('Mật khẩu ít nhất 8 ký tự');
    if(users[key])fail('Tên đã có người dùng');
    if(key===ADMIN&&(!ADMIN_KEY||b.adminKey!==ADMIN_KEY))fail('Tên này được dành riêng');
    const salt=crypto.randomBytes(16).toString('hex');
    users[key]={id:crypto.randomUUID(),name,salt,hash:hash(pass,salt),money:0,admin:!Object.keys(users).length||key===ADMIN};save();
    return api.login(b,ip);
  },
  login(b){
    const key=String(b.name||'').trim().toLowerCase(),u=users[key],t=tries.get(key)||{n:0,at:0};
    if(t.n>=5&&Date.now()-t.at<60000)fail('Sai quá nhiều lần, chờ 1 phút');
    if(!u||!crypto.timingSafeEqual(Buffer.from(u.hash,'hex'),Buffer.from(hash(String(b.pass||''),u.salt),'hex'))){tries.set(key,{n:t.n+1,at:Date.now()});fail('Sai tên hoặc mật khẩu');}
    tries.delete(key);for(const s of sessions.values())if(s.id===u.id)drop(s);
    const token=crypto.randomBytes(32).toString('hex');
    sessions.set(token,{token,id:u.id,key,name:u.name,room:null,res:null,q:[],seen:Date.now(),chat:[],look:{},p:null});
    return {token,id:u.id,name:u.name,money:u.money,admin:u.admin};
  },
  join(b,ip,s){
    const name=String(b.room||'chung').trim().slice(0,20)||'chung',pass=String(b.pass||'').slice(0,40);
    let r=rooms.get(name);
    if(b.create){if(r)fail('Phòng đã tồn tại');r={pass,max:num(b.max||8,2,30),owner:s.id,area:Math.floor(num(b.area,0,15))};}
    if(!r)fail('Không có phòng này');
    if(r.pass&&r.pass!==pass)fail('Sai mật khẩu phòng');
    if(s.room!==name&&inRoom(name).length>=r.max)fail('Phòng đã đầy');
    leave(s);rooms.set(name,r);s.room=name;s.p=null;
    for(const k of ['skin','hair','shirt','pants','hat','hatc','vest','style','top','bottom','shoes','glasses','mask','jewel','gloves','bag','tattoo'])s.look[k]=Math.floor(num(b.look&&b.look[k],0,30));
    const others=inRoom(name).filter(o=>o!==s).map(o=>({id:o.id,name:o.name,look:o.look,p:o.p}));
    cast(name,{t:'joined',id:s.id,name:s.name,look:s.look},s);
    s.since=Date.now();return {room:name,area:r.area||0,players:others};
  },
  pos(b,ip,s){
    if(!s.room)return {};
    const now=Date.now(),p={x:num(b.x,-117.4,117.4),y:num(b.y,0,30),z:num(b.z,-117.4,262),f:num(b.f,-100,100),a:['p1','p2','p3','kick'].includes(b.a)?b.a:null,h:b.h?1:0};
    if(s.p){const d=Math.hypot(p.x-s.p.x,p.z-s.p.z),max=14*(now-s.at)/1000+2;if(d>max){const k=max/d;p.x=s.p.x+(p.x-s.p.x)*k;p.z=s.p.z+(p.z-s.p.z)*k;}}
    s.p=p;s.at=now;cast(s.room,{t:'pos',id:s.id,p},s);return {};
  },
  chat(b,ip,s){
    if(!s.room)fail('Chưa vào phòng');
    const now=Date.now();s.chat=s.chat.filter(t=>now-t<8000);if(s.chat.length>=5)fail('Bạn gửi quá nhanh');s.chat.push(now);
    let text=String(b.text||'').trim().slice(0,160),m;if(!text)return {};
    if((m=text.match(/^\/(tien|kick)\s+(\S+)\s*(\d*)$/))){
      const u=users[m[2].toLowerCase()],target=[...sessions.values()].find(o=>o.key===m[2].toLowerCase()),r=rooms.get(s.room),admin=users[s.key].admin;
      if(m[1]==='tien'){if(!admin)fail('Chỉ Admin được cấp tiền');if(!u)fail('Không có tài khoản này');u.money=num((u.money||0)+Number(m[3]),0,1e12);save();if(target)emit(target,{t:'money'});}
      else{if(!admin&&r.owner!==s.id)fail('Chỉ chủ phòng hoặc Admin');if(!target||target.room!==s.room)fail('Người này không ở trong phòng');emit(target,{t:'kicked'});leave(target);}
      emit(s,{t:'info',text:'Đã thực hiện lệnh'});return {};
    }
    const me=users[s.key],find=n=>[...sessions.values()].find(o=>o.key===n.toLowerCase()),info=t=>emit(s,{t:'info',text:t});
    if((m=text.match(/^\/(ban|moi)\s+(\S+)$/))){
      const k=m[2].toLowerCase(),u=users[k],o=find(k);if(!u||k===s.key)fail('Không có tài khoản này');
      if(m[1]==='ban'){me.friends=[...new Set([...(me.friends||[]),k])];save();const both=(u.friends||[]).includes(s.key);info(both?'Đã thành bạn bè':'Đã gửi lời kết bạn');if(o)emit(o,{t:'info',text:both?s.name+' đã đồng ý kết bạn':s.name+' muốn kết bạn: gõ /ban '+s.name});}
      else{if(!o)fail('Người này không online');o.invite={from:s.key,at:now};info('Đã mời '+o.name);emit(o,{t:'info',text:s.name+' mời bạn vào đội (phòng '+s.room+'): gõ /ok'});}
      return {};
    }
    if(text==='/ok'){const o=s.invite&&now-s.invite.at<60000&&find(s.invite.from);if(!o)fail('Không có lời mời còn hạn');o.team=o.team||crypto.randomUUID();s.team=o.team;s.invite=null;for(const x of sessions.values())if(x.team===s.team)emit(x,{t:'info',text:s.name+' đã vào đội'});return {};}
    if(text==='/roidoi'){s.team=null;info('Đã rời đội');return {};}
    if(text==='/dong'){const r=rooms.get(s.room),n=s.room;if(n==='chung')fail('Không thể đóng thế giới chung');if(r.owner!==s.id&&!me.admin)fail('Chỉ chủ phòng hoặc Admin');for(const o of inRoom(n)){emit(o,{t:'kicked'});leave(o);}rooms.delete(n);return {};}
    if((m=text.match(/^\/d\s+(.+)$/))){if(!s.team)fail('Bạn chưa có đội');const msg={t:'chat',from:'[đội] '+s.name,text:m[1].replace(BAD,'***'),at:now};for(const o of sessions.values())if(o.team===s.team)emit(o,msg);return {};}
    let to=null;if((m=text.match(/^\/w\s+(\S+)\s+(.+)$/))){to=inRoom(s.room).find(o=>o.key===m[1].toLowerCase());if(!to)fail('Người này không ở trong phòng');text=m[2];}
    const msg={t:'chat',from:s.name,text:text.replace(BAD,'***'),at:now,private:!!to};
    if(to){emit(to,msg);emit(s,msg);}else cast(s.room,msg);return {};
  },
  leave(b,ip,s){leave(s);return {};},
  who(b,ip,s){
    const me=users[s.key],r=rooms.get(s.room),level=u=>1+Math.floor((u.mins||0)/10);
    const friends=(me.friends||[]).filter(k=>users[k]&&(users[k].friends||[]).includes(s.key)).map(k=>({name:users[k].name,online:[...sessions.values()].some(o=>o.key===k)}));
    return {friends,owner:!!r&&s.room!=='chung'&&(r.owner===s.id||me.admin),players:s.room?inRoom(s.room).map(o=>({id:o.id,name:o.name,level:level(users[o.key]),avatar:o.avatar||'👤',me:o===s,mate:!!s.team&&o.team===s.team})):[]};
  },
  avatar(b,ip,s){if(['👤','👷','😎','🐯','🐲','⚡'].includes(b.avatar))s.avatar=b.avatar;return {};},
  houses(b,ip,s){const owners={};for(const u of Object.values(users))if(u.house)owners[u.house]=u.name;return {owners,mine:users[s.key].house||0};},
  buyhouse(b,ip,s){
    const n=Math.floor(Number(b.n)),me=users[s.key];
    if(!(n>=1&&n<=20))fail('Số nhà không hợp lệ');
    if(me.house)fail('Bạn đã có nhà rồi');
    if(Object.values(users).some(u=>u.house===n))fail('Nhà này đã có người mua');
    me.house=n;save();return {n};
  },
  claim(b,ip,s){const u=users[s.key],money=u.money||0;if(money){u.money=0;save();}return {money};},
  logout(b,ip,s){drop(s);return {};}
};
http.createServer((req,res)=>{
  const url=new URL(req.url,'http://x');
  if(url.pathname==='/'){res.writeHead(200,{'Content-Type':'text/html; charset=utf-8'});return fs.createReadStream(GAME).pipe(res);}
  if(url.pathname==='/events'){
    const x=sessions.get(url.searchParams.get('token'));if(!x){res.writeHead(401);return res.end();}
    res.setHeader('Content-Type','application/json');res.setHeader('Cache-Control','no-store');
    if(x.res){x.res.end('[]');x.res=null;}clearTimeout(x.timer);x.seen=Date.now();x.res=res;
    x.timer=setTimeout(()=>{if(x.res===res){x.res=null;res.end('[]');}},20000);
    res.on('close',()=>{if(x.res===res){x.res=null;x.seen=Date.now();}});return flush(x);
  }
  const fn=url.pathname.startsWith('/api/')&&api[url.pathname.slice(5)];
  if(req.method!=='POST'||!fn||!Object.hasOwn(api,url.pathname.slice(5))){res.writeHead(404);return res.end();}
  let body='';req.on('data',c=>{body+=c;if(body.length>2000)req.destroy();});
  req.on('end',()=>{
    const send=(code,d)=>{res.writeHead(code,{'Content-Type':'application/json'});res.end(JSON.stringify(d));};
    try{const b=JSON.parse(body||'{}'),name=url.pathname.slice(5),s=sessions.get(b.token);
      if(name!=='login'&&name!=='register'){if(!s)return send(401,{error:'Hãy đăng nhập lại'});s.seen=Date.now();}
      send(200,fn(b,req.socket.remoteAddress,s));}catch(e){send(400,{error:e.message});}
  });
}).listen(process.env.PORT||3000,()=>console.log('Mở http://localhost:'+(process.env.PORT||3000)));
setInterval(()=>{for(const s of sessions.values())if(!s.res&&Date.now()-s.seen>40000)drop(s);},10000).unref();
