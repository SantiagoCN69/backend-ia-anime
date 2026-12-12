require('dotenv').config();
const express = require('express');
const cors = require('cors');
const rateLimit = require('express-rate-limit');
const Groq = require('groq-sdk');

// ================== APP ==================
const app = express();

app.use(cors({ origin: '*' }));
app.use(express.json({ limit: '10kb' }));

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

// Timeout de 30s para evitar que una request quede colgada
const groqClients = API_KEYS.map(key => new Groq({ apiKey: key, timeout: 30000 }));

// Claves agotadas temporalmente (rate limit / cuota) -> timestamp hasta el que se evitan
const blockedKeys = new Map(); // index -> timestamp
const BLOCK_DURATION = 60 * 1000; // 1 minuto de cooldown por defecto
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
  const status = err.status || err.statusCode;
  return status === 429 ||
    err.code === 'rate_limit_exceeded' ||
    /rate limit|quota|too many requests/i.test(err.message || '');
}

// Respeta el header Retry-After de Groq si existe (máx 15 min)
function getRetryDelayMs(err) {
  const retryAfter = err?.headers?.['retry-after'];
  const seconds = Number(retryAfter);
  if (!Number.isNaN(seconds) && seconds > 0) {
    return Math.min(seconds * 1000, 15 * 60 * 1000);
  }
  return BLOCK_DURATION;
}

// ================== ROUTES ==================
app.get('/', (_, res) => {
  res.send('API Groq funcionando 🚀');
});

app.post('/api/chat', async (req, res) => {
  try {
    const { message } = req.body;

    // Los prompts del frontend son plantillas largas (~1-2k chars)
    if (typeof message !== 'string' || !message.trim() || message.length > 4000) {
      return res.status(400).json({ error: 'El mensaje debe ser un texto entre 1 y 4000 caracteres' });
    }
    const prompt = message.trim();

    // Probar con cada key disponible hasta que una responda
    let completion = null;
    let lastError = null;

    for (let attempt = 0; attempt < API_KEYS.length; attempt++) {
      const selected = getNextClient();
      if (!selected) break; // todas las keys están en cooldown

      try {
        completion = await selected.client.chat.completions.create({
          model: 'openai/gpt-oss-120b',
          temperature: 0.2,
          max_tokens: 500,
          messages: [
            { role: 'user', content: prompt }
          ]
        });
        break;
      } catch (err) {
        lastError = err;
        console.error(`⚠️ Key #${selected.index + 1} falló: ${err.message}`);
        if (isQuotaError(err)) {
          // Cooldown según Retry-After (o 1 min por defecto)
          blockedKeys.set(selected.index, Date.now() + getRetryDelayMs(err));
        } else {
          break; // error que no es de cuota: no tiene sentido probar otra key
        }
      }
    }

    if (!completion) {
      const isQuota = lastError && isQuotaError(lastError);
      return res.status(isQuota ? 429 : 500).json({
        error: isQuota ? 'Cuota de API temporalmente agotada' : 'Error interno'
      });
    }

    res.json({
      response: completion.choices[0].message.content
    });

  } catch (err) {
    console.error('❌ Error:', err.message);
    res.status(500).json({
      error: 'Error interno'
    });
  }
});

// ================== SERVER ==================
const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`✅ Servidor activo: http://localhost:${PORT}`);
});
