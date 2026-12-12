require('dotenv').config();
const express = require('express');
const cors = require('cors');
const rateLimit = require('express-rate-limit');
const Groq = require('groq-sdk');

// ================== APP ==================
const app = express();

// Solo orígenes permitidos (producción + desarrollo local)
const ALLOWED_ORIGINS = [
  'https://ani.zenlite.workers.dev',
  'https://anizenlite.netlify.app',
  'http://localhost:4321',
  'http://localhost:3000',
  'http://127.0.0.1:5501',
  'http://localhost:5501'
];

app.use(cors({
  origin: (origin, callback) => {
    // Permite requests sin origen (Postman, curl, same-origin) y los de la lista
    if (!origin || ALLOWED_ORIGINS.includes(origin)) {
      return callback(null, true);
    }
    callback(new Error('Origen no permitido por CORS'));
  }
}));
app.use(express.json());

// ================== RATE LIMIT ==================
app.use(rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 100
}));

// ================== GROQ ==================
// Soporta hasta 5 keys: GROQ_API_KEY, GROQ_API_KEY2 ... GROQ_API_KEY5
const API_KEY_NAMES = ['GROQ_API_KEY', 'GROQ_API_KEY2', 'GROQ_API_KEY3', 'GROQ_API_KEY4', 'GROQ_API_KEY5'];
const API_KEYS = API_KEY_NAMES
  .map(name => process.env[name])
  .filter(Boolean);

if (API_KEYS.length === 0) {
  console.error('❌ Falta GROQ_API_KEY en el archivo .env');
  process.exit(1);
}

console.log(`🔑 ${API_KEYS.length} API key(s) cargada(s)`);

const groqClients = API_KEYS.map(key => new Groq({ apiKey: key }));

// Claves agotadas temporalmente (rate limit / cuota) -> timestamp hasta el que se evitan
const blockedKeys = new Map(); // index -> timestamp
const BLOCK_DURATION = 60 * 1000; // 1 minuto de cooldown
let currentKeyIndex = 0;

function getNextClient() {
  const now = Date.now();
  // Limpiar bloqueos expirados
  for (const [idx, until] of blockedKeys) {
    if (until <= now) blockedKeys.delete(idx);
  }

  // Buscar la siguiente key disponible (round-robin)
  for (let i = 0; i < groqClients.length; i++) {
    const idx = (currentKeyIndex + i) % groqClients.length;
    if (!blockedKeys.has(idx)) {
      currentKeyIndex = (idx + 1) % groqClients.length;
      return { client: groqClients[idx], index: idx };
    }
  }
  return null; // todas bloqueadas
}

function isQuotaError(err) {
  return err.status === 429 ||
    err.code === 'rate_limit_exceeded' ||
    /rate limit|quota|too many requests/i.test(err.message || '');
}

// ================== ROUTES ==================
app.get('/', (_, res) => {
  res.send('API Groq funcionando 🚀');
});

app.post('/api/chat', async (req, res) => {
  try {
    const { message } = req.body;

    if (!message) {
      return res.status(400).json({ error: 'Mensaje requerido' });
    }

    // Probar con cada key disponible hasta que una responda
    let completion = null;
    let lastError = null;

    for (let attempt = 0; attempt < API_KEYS.length; attempt++) {
      const selected = getNextClient();
      if (!selected) break; // todas las keys están en cooldown

      try {
        completion = await selected.client.chat.completions.create({
          model: 'openai/gpt-oss-120b',
          reasoning_effort: 'low',
          temperature: 0.2,
          max_tokens: 500,
          messages: [
            { role: 'user', content: message }
          ]
        });
        break;
      } catch (err) {
        lastError = err;
        console.error(`⚠️ Key #${selected.index + 1} falló: ${err.message}`);
        if (isQuotaError(err)) {
          blockedKeys.set(selected.index, Date.now() + BLOCK_DURATION);
        } else {
          break; // error que no es de cuota: no tiene sentido probar otra key
        }
      }
    }

    if (!completion) {
      throw lastError || new Error('Todas las API keys están temporalmente bloqueadas');
    }

    res.json({
      response: completion.choices[0].message.content
    });

  } catch (err) {
    console.error('❌ Error:', err.message);
    res.status(500).json({
      error: 'Error interno',
      details: err.message
    });
  }
});

// ================== SERVER ==================
const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`✅ Servidor activo: http://localhost:${PORT}`);
});
