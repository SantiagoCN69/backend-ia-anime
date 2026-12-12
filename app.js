require('dotenv').config();
const express = require('express');
const cors = require('cors');
const rateLimit = require('express-rate-limit');
const Groq = require('groq-sdk');

const app = express();

const ALLOWED_ORIGINS = [
  'https://ani.zenlite.workers.dev',
  'https://anizenlite.netlify.app',
  'http://localhost:4321',
  'http://localhost:3000'
];

app.use(cors({
  origin: (origin, callback) => {
    if (!origin || ALLOWED_ORIGINS.includes(origin)) {
      return callback(null, true);
    }
    callback(new Error('Origen no permitido por CORS'));
  }
}));

app.use(express.json({ limit: '10kb' }));

app.use('/api/', rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 60,
  standardHeaders: true,
  legacyHeaders: false
}));

const API_KEYS = ['GROQ_API_KEY', 'GROQ_API_KEY2', 'GROQ_API_KEY3', 'GROQ_API_KEY4', 'GROQ_API_KEY5']
  .map(name => process.env[name])
  .filter(Boolean);

if (API_KEYS.length === 0) {
  console.error('Falta GROQ_API_KEY en .env');
  process.exit(1);
}

const groqClients = API_KEYS.map(key => new Groq({ apiKey: key }));
const blockedKeys = new Map();
let currentKeyIndex = 0;

function getNextClient() {
  const now = Date.now();
  for (const [idx, until] of blockedKeys) {
    if (until <= now) blockedKeys.delete(idx);
  }

  for (let i = 0; i < groqClients.length; i++) {
    const idx = (currentKeyIndex + i) % groqClients.length;
    if (!blockedKeys.has(idx)) {
      currentKeyIndex = (idx + 1) % groqClients.length;
      return { client: groqClients[idx], index: idx };
    }
  }
  return null;
}

function getRetryDelayMs(err) {
  const retryAfter = err?.headers?.['retry-after'];
  const seconds = Number(retryAfter);
  if (!Number.isNaN(seconds) && seconds > 0) {
    return Math.min(seconds * 1000, 15 * 60 * 1000);
  }
  return 60 * 1000;
}

function isQuotaError(err) {
  return err?.status === 429 ||
    err?.code === 'rate_limit_exceeded' ||
    /rate limit|quota|too many requests/i.test(err?.message || '');
}

const SYSTEM_PROMPT = `Eres un experto en catálogo de anime (MyAnimeList/AniList).
Responde exclusivamente en formato JSON válido con esta estructura:
{
  "title_romaji": "Título oficial en romaji",
  "title_english": "Título en inglés o null",
  "title_spanish": "Título conocido en español o null",
  "confidence": "alta | media | baja"
}
No agregues explicaciones ni markdown.`;

app.get('/', (_, res) => {
  res.json({ status: 'ok' });
});

app.post('/api/chat', async (req, res) => {
  const { message } = req.body;

  if (typeof message !== 'string' || !message.trim() || message.length > 500) {
    return res.status(400).json({ error: 'El mensaje debe ser un texto entre 1 y 500 caracteres' });
  }

  let completion = null;
  let lastError = null;

  for (let attempt = 0; attempt < API_KEYS.length; attempt++) {
    const selected = getNextClient();
    if (!selected) break;

    try {
      completion = await selected.client.chat.completions.create({
        model: 'openai/gpt-oss-120b',
        reasoning_effort: 'low',
        temperature: 0.2,
        max_tokens: 300,
        response_format: { type: 'json_object' },
        messages: [
          { role: 'system', content: SYSTEM_PROMPT },
          { role: 'user', content: message.trim() }
        ]
      });
      break;
    } catch (err) {
      lastError = err;
      console.error(`Key #${selected.index + 1} falló (${err.status || 'ERR'}): ${err.message}`);

      if (isQuotaError(err)) {
        blockedKeys.set(selected.index, Date.now() + getRetryDelayMs(err));
      } else {
        break;
      }
    }
  }

  if (!completion) {
    const status = lastError && !isQuotaError(lastError) ? 500 : 429;
    return res.status(status).json({
      error: status === 429 ? 'Cuota de API temporalmente agotada' : 'Error al procesar la solicitud'
    });
  }

  try {
    const parsed = JSON.parse(completion.choices[0].message.content);
    return res.json({ data: parsed });
  } catch {
    return res.json({ response: completion.choices[0].message.content });
  }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`Servidor activo en http://localhost:${PORT} (${API_KEYS.length} keys)`);
});