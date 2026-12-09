import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const webRoot = path.join(here, 'www');
const port = Number(process.env.PORT || 8787);
const apiKey = process.env.OPENAI_API_KEY;
const mime = {'.html':'text/html; charset=utf-8','.js':'text/javascript; charset=utf-8','.css':'text/css; charset=utf-8','.svg':'image/svg+xml','.webmanifest':'application/manifest+json','.json':'application/json'};
const hits = new Map();
const leaderboardFile = process.env.LEADERBOARD_FILE || path.join(here, 'data', 'leaderboard.json');
function readLeaderboard(){try{return JSON.parse(fs.readFileSync(leaderboardFile,'utf8'))}catch{return []}}
function writeLeaderboard(rows){fs.mkdirSync(path.dirname(leaderboardFile),{recursive:true});fs.writeFileSync(leaderboardFile,JSON.stringify(rows.slice(-20000),null,2),'utf8')}
const VOICES = new Set(['marin','cedar','coral','alloy','ash','sage','verse','ballad']);
const scoreHits = new Map();
const chatHits = new Map();
function saoPauloDate(){const parts=new Intl.DateTimeFormat('en-CA',{timeZone:'America/Sao_Paulo',year:'numeric',month:'2-digit',day:'2-digit'}).formatToParts(new Date());const o=Object.fromEntries(parts.map(p=>[p.type,p.value]));return `${o.year}-${o.month}-${o.day}`}
function saoPauloWeek(){const [y,m,d]=saoPauloDate().split('-').map(Number);const date=new Date(Date.UTC(y,m-1,d));const weekday=(date.getUTCDay()+6)%7;date.setUTCDate(date.getUTCDate()-weekday);return `${date.getUTCFullYear()}-${String(date.getUTCMonth()+1).padStart(2,'0')}-${String(date.getUTCDate()).padStart(2,'0')}`}
function getPeriodKey(period){return period==='weekly'?saoPauloWeek():saoPauloDate()}

async function readJson(req){let raw='';for await(const chunk of req){raw+=chunk;if(raw.length>40000)throw new Error('Request too large')}return raw?JSON.parse(raw):{}}

const server = http.createServer(async (req, res) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  if(req.method==='OPTIONS'){res.writeHead(204);return res.end()}
  if (req.method === 'GET' && req.url === '/health') {
    res.writeHead(200, {'Content-Type':'application/json','Cache-Control':'no-store'});
    return res.end(JSON.stringify({ok:true,service:'inclua-ai',rankingStorage:fs.existsSync(leaderboardFile)?'available':'ready',chatConfigured:!!apiKey,voiceConfigured:!!apiKey,chatModel:process.env.OPENAI_CHAT_MODEL||'gpt-6.2-astra',realtimeModel:process.env.OPENAI_REALTIME_MODEL||'gpt-realtime-2.1-mini'}));
  }
  if (req.method === 'GET' && req.url.startsWith('/leaderboard')) {
    const url=new URL(req.url,'http://localhost');
    const period=url.searchParams.get('period')==='weekly'?'weekly':'daily';
    const key=getPeriodKey(period);
    const entries=readLeaderboard().filter(x=>x.period===period&&x.periodKey===key).sort((a,b)=>b.score-a.score).slice(0,50);
    res.writeHead(200, {'Content-Type':'application/json','Cache-Control':'no-store'});
    return res.end(JSON.stringify({period,periodKey:key,entries}));
  }
  if (req.method === 'POST' && req.url === '/scores') {
    let input={};try{input=await readJson(req)}catch(e){res.writeHead(400,{'Content-Type':'application/json'});return res.end(JSON.stringify({error:'Pedido inválido.'}))}
    const nickname=typeof input.nickname==='string'?input.nickname.trim().replace(/[<>]/g,'').slice(0,18):'';
    const playerId=typeof input.playerId==='string'?input.playerId.replace(/[^a-zA-Z0-9_-]/g,'').slice(0,64):'';
    const points=Number(input.points);
    if(!nickname || !playerId || ![5,10,15,25].includes(points)){res.writeHead(400,{'Content-Type':'application/json'});return res.end(JSON.stringify({error:'Apelido, jogador ou pontuação inválida.'}))}
    const ip=req.socket.remoteAddress||'unknown';const now=Date.now();const recent=(scoreHits.get(ip)||[]).filter(t=>now-t<60_000);
    if(recent.length>=120){res.writeHead(429,{'Content-Type':'application/json'});return res.end(JSON.stringify({error:'Muitas pontuações em pouco tempo. Aguarde.'}))}
    recent.push(now);scoreHits.set(ip,recent);
    const rows=readLeaderboard();
    for(const period of ['daily','weekly']){
      const periodKey=getPeriodKey(period);let row=rows.find(x=>x.period===period&&x.periodKey===periodKey&&x.playerId===playerId);
      if(row){row.nickname=nickname;row.score+=points;row.updatedAt=new Date().toISOString()}
      else rows.push({period,periodKey,playerId,nickname,score:points,updatedAt:new Date().toISOString()});
    }
    writeLeaderboard(rows);res.writeHead(200,{'Content-Type':'application/json','Cache-Control':'no-store'});return res.end(JSON.stringify({ok:true}));
  }
  if (req.method === 'POST' && req.url === '/chat') {
    let input={};try{input=await readJson(req)}catch(e){res.writeHead(400,{'Content-Type':'application/json'});return res.end(JSON.stringify({error:'Mensagem inválida ou muito grande.'}))}
    const messages=Array.isArray(input.messages)?input.messages.slice(-24):[];
    const allowed=messages.length>0&&messages.every(m=>m&&['user','assistant'].includes(m.role)&&typeof m.content==='string'&&m.content.trim().length>0&&m.content.length<=6000)&&messages.reduce((n,m)=>n+m.content.length,0)<=30000;
    if(!allowed){res.writeHead(400,{'Content-Type':'application/json'});return res.end(JSON.stringify({error:'Envie uma conversa válida, com mensagens de até 6.000 caracteres.'}))}
    const ip=req.socket.remoteAddress||'unknown';const now=Date.now();const recent=(chatHits.get(ip)||[]).filter(t=>now-t<60_000);
    if(recent.length>=12){res.writeHead(429,{'Content-Type':'application/json'});return res.end(JSON.stringify({error:'Muitas mensagens em pouco tempo. Aguarde um minuto.'}))}
    recent.push(now);chatHits.set(ip,recent);
    if(!apiKey){res.writeHead(503,{'Content-Type':'application/json'});return res.end(JSON.stringify({error:'A IA ainda não foi ativada: o servidor precisa ter a chave de API configurada pelo responsável.'}))}
    try{
      const upstream=await fetch('https://api.openai.com/v1/responses',{
        method:'POST',headers:{'Authorization':`Bearer ${apiKey}`,'Content-Type':'application/json'},
        body:JSON.stringify({
          model:process.env.OPENAI_CHAT_MODEL||'gpt-6.2-astra',
          instructions:'Você é a inteligência artificial do INCLUA AI, um assistente geral útil, competente e respeitoso. Responda em português brasileiro por padrão, com clareza, precisão e boa organização. Ajude em uma ampla variedade de assuntos: explicações, estudos, escrita, planejamento, tecnologia, criatividade e acessibilidade. Quando a pergunta depender de informações atuais ou de pesquisa factual, use a ferramenta de busca na web e apresente as fontes consultadas. Adapte a linguagem à idade e às necessidades de quem conversa; seja especialmente claro, paciente e inclusivo. Não invente fatos, fontes, ações executadas ou capacidades. Quando não souber ou faltar contexto, diga isso e faça uma pergunta objetiva. Em temas médicos, jurídicos ou financeiros, ofereça informação geral, não diagnóstico ou decisão profissional. Nunca substitua serviços de emergência ou apoio humano. Não solicite senhas, chaves secretas, dados bancários ou informações pessoais desnecessárias. Não diga que é o ChatGPT; apresente-se como a IA do INCLUA AI.',
          input:messages.map(m=>({role:m.role,content:[{type:'input_text',text:m.content}]})),
          max_output_tokens:1800,
          tools:[{type:'web_search'}],
          tool_choice:'auto',
          store:false,
          stream:true
        })
      });
      if(!upstream.ok){const raw=await upstream.text();let data={};try{data=JSON.parse(raw)}catch{};res.writeHead(upstream.status>=500?502:upstream.status,{'Content-Type':'application/json','Cache-Control':'no-store'});return res.end(JSON.stringify({error:data.error?.message||'O serviço de IA não conseguiu responder. Tente novamente.'}))}
      res.writeHead(200,{'Content-Type':'text/event-stream; charset=utf-8','Cache-Control':'no-cache, no-transform','Connection':'keep-alive','X-Accel-Buffering':'no'});
      try{for await(const chunk of upstream.body){if(res.destroyed)break;if(!res.write(Buffer.from(chunk)))await new Promise(resolve=>res.once('drain',resolve));}}catch(streamError){if(!res.destroyed)res.write('event: error\ndata: {"type":"error","error":{"message":"A conexão com a IA foi interrompida."}}\n\n');}
      if(!res.destroyed)res.end();return;
    }catch(err){res.writeHead(502,{'Content-Type':'application/json'});return res.end(JSON.stringify({error:'Falha ao conectar com o serviço de IA.'}))}
  }
  if (req.method === 'POST' && req.url === '/token') {
    let input={};try{input=await readJson(req)}catch(e){res.writeHead(400, {'Content-Type':'application/json'});return res.end(JSON.stringify({error:'Pedido inválido.'}))}
    const voice=VOICES.has(input.voice)?input.voice:'marin';
    const ip = req.socket.remoteAddress || 'unknown';
    const now = Date.now();
    const recent = (hits.get(ip) || []).filter(t => now - t < 60_000);
    if (recent.length >= 10) { res.writeHead(429, {'Content-Type':'application/json'}); return res.end(JSON.stringify({error:'Muitas tentativas. Aguarde um minuto.'})); }
    recent.push(now); hits.set(ip, recent);
    if (!apiKey) { res.writeHead(503, {'Content-Type':'application/json'}); return res.end(JSON.stringify({error:'Servidor sem OPENAI_API_KEY configurada.'})); }
    try {
      const upstream = await fetch('https://api.openai.com/v1/realtime/client_secrets', {
        method: 'POST',
        headers: {'Authorization': `Bearer ${apiKey}`, 'Content-Type':'application/json'},
        body: JSON.stringify({
          expires_after: {anchor:'created_at', seconds:600},
          session: {
            type:'realtime', model:process.env.OPENAI_REALTIME_MODEL||'gpt-realtime-2.1-mini',
            instructions:'Você é a inteligência artificial do INCLUA AI. Converse em português brasileiro, com voz natural, clara, acolhedora e respeitosa. Ajude em ampla variedade de assuntos, como explicações, estudos, escrita, planejamento, tecnologia, criatividade e acessibilidade. Adapte o vocabulário e o ritmo à pessoa, sem infantilizar. Seja honesta quando não souber; não invente fatos nem diga que executou ações no aparelho. Em temas médicos, jurídicos e financeiros, ofereça informação geral, sem substituir profissionais. Em situações urgentes, recomende ajuda humana presencial. Nunca solicite senhas, chaves secretas ou dados bancários.',
            audio: {input:{transcription:{model:'gpt-4o-mini-transcribe',language:'pt'},turn_detection:{type:'server_vad'}},output:{voice}}
          }
        })
      });
      const body = await upstream.text();
      res.writeHead(upstream.status, {'Content-Type':'application/json','Cache-Control':'no-store'});
      res.end(body);
    } catch (err) {
      res.writeHead(502, {'Content-Type':'application/json'});
      res.end(JSON.stringify({error:'Falha ao solicitar sessão de voz.'}));
    }
    return;
  }
  if (req.method === 'POST' && req.url === '/speak') {
    const ip=req.socket.remoteAddress||'unknown';const now=Date.now();const recent=(hits.get(ip)||[]).filter(t=>now-t<60_000);
    if(recent.length>=30){res.writeHead(429, {'Content-Type':'application/json'});return res.end(JSON.stringify({error:'Limite de testes de voz atingido. Aguarde um minuto.'}));}
    recent.push(now);hits.set(ip,recent);
    let input={};try{input=await readJson(req)}catch(e){res.writeHead(400, {'Content-Type':'application/json'});return res.end(JSON.stringify({error:'Pedido inválido.'}))}
    const voice=VOICES.has(input.voice)?input.voice:'marin';
    if (!apiKey) { res.writeHead(503, {'Content-Type':'application/json'}); return res.end(JSON.stringify({error:'Servidor sem OPENAI_API_KEY configurada.'})); }
    const text=typeof input.text==='string'?input.text.trim().slice(0,4000):'';
    if(!text){res.writeHead(400, {'Content-Type':'application/json'});return res.end(JSON.stringify({error:'Texto vazio.'}));}
    try {
      const upstream=await fetch('https://api.openai.com/v1/audio/speech',{method:'POST',headers:{'Authorization':`Bearer ${apiKey}`,'Content-Type':'application/json'},body:JSON.stringify({model:'gpt-4o-mini-tts',voice,instructions:'Fale em português brasileiro com clareza, ritmo tranquilo, tom acolhedor e pronúncia natural.',input:text,response_format:'mp3'})});
      if(!upstream.ok){const detail=await upstream.text();res.writeHead(upstream.status,{'Content-Type':'application/json'});return res.end(JSON.stringify({error:'Falha ao gerar voz neural: '+detail.slice(0,240)}));}
      res.writeHead(200,{'Content-Type':'audio/mpeg','Cache-Control':'no-store'});upstream.body.pipeTo(new WritableStream({write(chunk){res.write(Buffer.from(chunk))},close(){res.end()},abort(){res.end()}})).catch(()=>res.end());
    } catch(err){res.writeHead(502,{'Content-Type':'application/json'});res.end(JSON.stringify({error:'Falha ao conectar ao serviço de voz.'}));}
    return;
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405); return res.end('Method not allowed'); }
  let pathname = decodeURIComponent(new URL(req.url, 'http://localhost').pathname);
  if (pathname === '/') pathname = '/index.html';
  const target = path.resolve(webRoot, '.' + pathname);
  if (!target.startsWith(webRoot + path.sep) && target !== path.join(webRoot,'index.html')) { res.writeHead(403); return res.end('Forbidden'); }
  fs.readFile(target, (err, data) => {
    if (err) { res.writeHead(404); return res.end('Not found'); }
    res.writeHead(200, {'Content-Type': mime[path.extname(target)] || 'application/octet-stream','Cache-Control':'no-cache'});
    if (req.method === 'HEAD') return res.end();
    res.end(data);
  });
});
server.listen(port, '0.0.0.0', () => console.log(`INCLUA AI em http://localhost:${port}`));
