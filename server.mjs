
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const webRoot = path.join(here, 'www');
const port = Number(process.env.PORT || 8787);

const apiKey = process.env.GEMINI_API_KEY;
const model = process.env.GEMINI_MODEL || 'gemini-flash-latest';
const enableSearch = process.env.GEMINI_ENABLE_SEARCH !== 'false';

const mime = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.webmanifest': 'application/manifest+json',
  '.json': 'application/json'
};

const hits = new Map();
const scoreHits = new Map();
const chatHits = new Map();

const leaderboardFile =
  process.env.LEADERBOARD_FILE ||
  path.join(here, 'data', 'leaderboard.json');

function readLeaderboard() {
  try {
    return JSON.parse(fs.readFileSync(leaderboardFile, 'utf8'));
  } catch {
    return [];
  }
}

function writeLeaderboard(rows) {
  fs.mkdirSync(path.dirname(leaderboardFile), { recursive: true });
  fs.writeFileSync(
    leaderboardFile,
    JSON.stringify(rows.slice(-20000), null, 2),
    'utf8'
  );
}

function saoPauloDate() {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Sao_Paulo',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).formatToParts(new Date());

  const o = Object.fromEntries(parts.map(p => [p.type, p.value]));

  return `${o.year}-${o.month}-${o.day}`;
}

function saoPauloWeek() {
  const [y, m, d] = saoPauloDate().split('-').map(Number);
  const date = new Date(Date.UTC(y, m - 1, d));
  const weekday = (date.getUTCDay() + 6) % 7;

  date.setUTCDate(date.getUTCDate() - weekday);

  return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, '0')}-${String(date.getUTCDate()).padStart(2, '0')}`;
}

function getPeriodKey(period) {
  return period === 'weekly' ? saoPauloWeek() : saoPauloDate();
}

async function readJson(req) {
  let raw = '';

  for await (const chunk of req) {
    raw += chunk;

    if (raw.length > 40000) {
      throw new Error('Request too large');
    }
  }

  return raw ? JSON.parse(raw) : {};
}

function sendJson(res, status, data) {
  if (res.headersSent) return;

  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  });

  res.end(JSON.stringify(data));
}

function getClientIp(req) {
  return req.socket.remoteAddress || 'unknown';
}

function checkRateLimit(map, ip, limit) {
  const now = Date.now();
  const recent = (map.get(ip) || []).filter(t => now - t < 60000);

  if (recent.length >= limit) {
    return false;
  }

  recent.push(now);
  map.set(ip, recent);

  return true;
}

const SYSTEM_INSTRUCTION = `
Você é a inteligência artificial do INCLUA AI, um assistente geral útil,
competente e respeitoso.

Responda em português brasileiro por padrão, com clareza, precisão e boa
organização.

Ajude em uma ampla variedade de assuntos: explicações, estudos, escrita,
planejamento, tecnologia, criatividade e acessibilidade.

Quando a pergunta depender de informações atuais ou de pesquisa factual,
utilize a ferramenta de busca na web quando ela estiver disponível.
Apresente as fontes consultadas quando possível.

Adapte a linguagem à idade e às necessidades de quem conversa.
Seja especialmente claro, paciente e inclusivo.

Não invente fatos, fontes, ações executadas ou capacidades.
Quando não souber ou faltar contexto, diga isso e faça uma pergunta objetiva.

Em temas médicos, jurídicos ou financeiros, ofereça informação geral,
não diagnóstico ou decisão profissional.

Nunca substitua serviços de emergência ou apoio humano.

Não solicite senhas, chaves secretas, dados bancários ou informações
pessoais desnecessárias.

Não diga que é o ChatGPT; apresente-se como a IA do INCLUA AI.
`;

const server = http.createServer(async (req, res) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    return res.end();
  }

  // STATUS DO SERVIDOR
  if (req.method === 'GET' && req.url === '/health') {
    return sendJson(res, 200, {
      ok: true,
      service: 'inclua-ai',
      provider: 'Google Gemini',
      rankingStorage: fs.existsSync(leaderboardFile)
        ? 'available'
        : 'ready',
      chatConfigured: !!apiKey,
      voiceConfigured: false,
      chatModel: model,
      searchEnabled: enableSearch
    });
  }

  // RANKING DIÁRIO E SEMANAL
  if (req.method === 'GET' && req.url.startsWith('/leaderboard')) {
    const url = new URL(req.url, 'http://localhost');
    const period =
      url.searchParams.get('period') === 'weekly'
        ? 'weekly'
        : 'daily';

    const key = getPeriodKey(period);

    const entries = readLeaderboard()
      .filter(x => x.period === period && x.periodKey === key)
      .sort((a, b) => b.score - a.score)
      .slice(0, 50);

    return sendJson(res, 200, {
      period,
      periodKey: key,
      entries
    });
  }

  // REGISTRO DE PONTUAÇÕES
  if (req.method === 'POST' && req.url === '/scores') {
    let input = {};

    try {
      input = await readJson(req);
    } catch {
      return sendJson(res, 400, {
        error: 'Pedido inválido.'
      });
    }

    const nickname =
      typeof input.nickname === 'string'
        ? input.nickname.trim().replace(/[<>]/g, '').slice(0, 18)
        : '';

    const playerId =
      typeof input.playerId === 'string'
        ? input.playerId.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 64)
        : '';

    const points = Number(input.points);

    if (
      !nickname ||
      !playerId ||
      ![5, 10, 15, 25].includes(points)
    ) {
      return sendJson(res, 400, {
        error: 'Apelido, jogador ou pontuação inválida.'
      });
    }

    const ip = getClientIp(req);

    if (!checkRateLimit(scoreHits, ip, 120)) {
      return sendJson(res, 429, {
        error: 'Muitas pontuações em pouco tempo. Aguarde.'
      });
    }

    const rows = readLeaderboard();

    for (const period of ['daily', 'weekly']) {
      const periodKey = getPeriodKey(period);

      let row = rows.find(x =>
        x.period === period &&
        x.periodKey === periodKey &&
        x.playerId === playerId
      );

      if (row) {
        row.nickname = nickname;
        row.score += points;
        row.updatedAt = new Date().toISOString();
      } else {
        rows.push({
          period,
          periodKey,
          playerId,
          nickname,
          score: points,
          updatedAt: new Date().toISOString()
        });
      }
    }

    writeLeaderboard(rows);

    return sendJson(res, 200, { ok: true });
  }

  // CHAT COM GOOGLE GEMINI
  if (req.method === 'POST' && req.url === '/chat') {
    let input = {};

    try {
      input = await readJson(req);
    } catch {
      return sendJson(res, 400, {
        error: 'Mensagem inválida ou muito grande.'
      });
    }

    const messages = Array.isArray(input.messages)
      ? input.messages.slice(-24)
      : [];

    const allowed =
      messages.length > 0 &&
      messages.every(m =>
        m &&
        ['user', 'assistant'].includes(m.role) &&
        typeof m.content === 'string' &&
        m.content.trim().length > 0 &&
        m.content.length <= 6000
      ) &&
      messages.reduce((n, m) => n + m.content.length, 0) <= 30000;

    if (!allowed) {
      return sendJson(res, 400, {
        error: 'Envie uma conversa válida, com mensagens de até 6.000 caracteres.'
      });
    }

    const ip = getClientIp(req);

    if (!checkRateLimit(chatHits, ip, 12)) {
      return sendJson(res, 429, {
        error: 'Muitas mensagens em pouco tempo. Aguarde um minuto.'
      });
    }

    if (!apiKey) {
      return sendJson(res, 503, {
        error: 'A IA ainda não foi ativada. Configure GEMINI_API_KEY no servidor.'
      });
    }

    const contents = messages.map(m => ({
      role: m.role === 'assistant' ? 'model' : 'user',
      parts: [{ text: m.content }]
    }));

    const requestBody = {
      systemInstruction: {
        parts: [{ text: SYSTEM_INSTRUCTION }]
      },
      contents,
      generationConfig: {
        temperature: 0.7,
        maxOutputTokens: 1800
      }
    };

    if (enableSearch) {
      requestBody.tools = [{ google_search: {} }];
    }

    try {
      const endpoint =
        `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:streamGenerateContent?alt=sse`;

      const upstream = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'x-goog-api-key': apiKey,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify(requestBody)
      });

      if (!upstream.ok) {
        const raw = await upstream.text();

        let data = {};

        try {
          data = JSON.parse(raw);
        } catch {}

        const message =
          data.error?.message ||
          'O serviço Gemini não conseguiu responder. Tente novamente.';

        return sendJson(
          res,
          upstream.status >= 500 ? 502 : upstream.status,
          { error: message }
        );
      }

      if (!upstream.body) {
        return sendJson(res, 502, {
          error: 'O serviço Gemini não retornou um fluxo de resposta.'
        });
      }

      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        'Connection': 'keep-alive',
        'X-Accel-Buffering': 'no'
      });

      const decoder = new TextDecoder();
      let buffer = '';

      function sendDelta(text) {
        if (!text || res.destroyed) return;

        const event = {
          type: 'response.output_text.delta',
          delta: text
        };

        res.write(
          `event: response.output_text.delta\n` +
          `data: ${JSON.stringify(event)}\n\n`
        );
      }

      function processEvent(eventText) {
        const lines = eventText.split(/\r?\n/);

        for (const line of lines) {
          if (!line.startsWith('data:')) continue;

          const rawData = line.slice(5).trim();

          if (!rawData || rawData === '[DONE]') continue;

          let data;

          try {
            data = JSON.parse(rawData);
          } catch {
            continue;
          }

          const parts =
            data.candidates?.[0]?.content?.parts || [];

          for (const part of parts) {
            if (typeof part.text === 'string') {
              sendDelta(part.text);
            }
          }

          if (data.error) {
            const errorEvent = {
              type: 'error',
              error: {
                message: data.error.message ||
                  'Ocorreu um erro durante a resposta da IA.'
              }
            };

            if (!res.destroyed) {
              res.write(
                `event: error\n` +
                `data: ${JSON.stringify(errorEvent)}\n\n`
              );
            }
          }
        }
      }

      try {
        for await (const chunk of upstream.body) {
          if (res.destroyed) break;

          buffer += decoder.decode(chunk, { stream: true });

          let boundary;

          while ((boundary = buffer.search(/\r?\n\r?\n/)) !== -1) {
            const eventText = buffer.slice(0, boundary);
            const separator = buffer.match(/\r?\n\r?\n/);

            buffer = buffer.slice(
              boundary + (separator ? separator[0].length : 2)
            );

            processEvent(eventText);
          }
        }

        buffer += decoder.decode();

        if (buffer.trim()) {
          processEvent(buffer);
        }

        if (!res.destroyed) {
          const completed = {
            type: 'response.completed'
          };

          res.write(
            `event: response.completed\n` +
            `data: ${JSON.stringify(completed)}\n\n`
          );

          res.end();
        }
      } catch {
        if (!res.destroyed) {
          const errorEvent = {
            type: 'error',
            error: {
              message: 'A conexão com a IA foi interrompida.'
            }
          };

          res.write(
            `event: error\n` +
            `data: ${JSON.stringify(errorEvent)}\n\n`
          );

          res.end();
        }
      }

      return;
    } catch {
      return sendJson(res, 502, {
        error: 'Falha ao conectar com o serviço Gemini.'
      });
    }
  }

  // VOZ EM TEMPO REAL: AINDA NÃO MIGRADA
  if (req.method === 'POST' && req.url === '/token') {
    return sendJson(res, 501, {
      error: 'A sessão de voz em tempo real ainda não foi migrada para a Gemini.'
    });
  }

  // TEXTO PARA VOZ: AINDA NÃO MIGRADO
  if (req.method === 'POST' && req.url === '/speak') {
    return sendJson(res, 501, {
      error: 'A geração de voz neural ainda não foi configurada. A voz do aplicativo precisa de uma implementação própria.'
    });
  }

  // ARQUIVOS DO APLICATIVO
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405);
    return res.end('Method not allowed');
  }

  let pathname;

  try {
    pathname = decodeURIComponent(
      new URL(req.url, 'http://localhost').pathname
    );
  } catch {
    res.writeHead(400);
    return res.end('Bad request');
  }

  if (pathname === '/') {
    pathname = '/index.html';
  }

  const target = path.resolve(webRoot, '.' + pathname);

  if (
    !target.startsWith(webRoot + path.sep) &&
    target !== path.join(webRoot, 'index.html')
  ) {
    res.writeHead(403);
    return res.end('Forbidden');
  }

  fs.readFile(target, (err, data) => {
    if (err) {
      res.writeHead(404);
      return res.end('Not found');
    }

    res.writeHead(200, {
      'Content-Type':
        mime[path.extname(target)] || 'application/octet-stream',
      'Cache-Control': 'no-cache'
    });

    if (req.method === 'HEAD') {
      return res.end();
    }

    res.end(data);
  });
});

server.listen(port, '0.0.0.0', () => {
  console.log(`INCLUA AI em http://localhost:${port}`);
});
    
