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
  'http://localhost:5501',
  'http://127.0.0.1:5500',
  'http://localhost:5500',
  'http://localhost:8080',
  'http://127.0.0.1:8080'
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

// Modelos en orden de preferencia. El límite de Groq es por modelo:
// si gpt-oss-120b agota su cuota diaria, gpt-oss-20b suele tener la suya.
const MODELS = ['openai/gpt-oss-120b', 'openai/gpt-oss-20b'];

// Claves agotadas temporalmente (rate limit / cuota) -> timestamp hasta el que se evitan.
// El cooldown escala con los fallos consecutivos: un 429 por minuto se
// resuelve rápido, pero la cuota DIARIA de Groq free tier no vuelve en 60s
// y reintentar cada minuto solo genera spam de errores y requests quemadas.
// El bloqueo es por par key+modelo (`index:model`): una key puede estar
// bloqueada para un modelo y disponible para otro.
const blockedKeys = new Map(); // 'index:model' -> timestamp hasta el que está bloqueada
const failCount = new Map();   // 'index:model' -> fallos de cuota consecutivos
const BASE_BLOCK = 60 * 1000;        // 1 minuto
const MAX_BLOCK = 30 * 60 * 1000;    // 30 minutos de tope para rate limit puntual
let currentKeyIndex = 0;

// Cuota diaria agotada (TPD/RPD): Groq la resetea a medianoche UTC.
function esCuotaDiaria(err) {
  const texto = `${err.code || ''} ${err.message || ''}`;
  return /per day|daily|TPD|RPD|tokens per day|requests per day/i.test(texto);
}

function msHastaMedianocheUtc() {
  const ahora = new Date();
  const proxima = Date.UTC(
    ahora.getUTCFullYear(), ahora.getUTCMonth(), ahora.getUTCDate() + 1
  );
  return proxima - ahora.getTime();
}

function registrarFalloCuota(keyModel, err) {
  const fallos = (failCount.get(keyModel) || 0) + 1;
  failCount.set(keyModel, fallos);

  let duracion;
  if (esCuotaDiaria(err)) {
    // Bloqueo largo: hasta el próximo reset diario (+2 min de margen).
    duracion = msHastaMedianocheUtc() + 2 * 60 * 1000;
  } else {
    // Backoff exponencial: 1min, 2min, 4min... hasta el tope.
    duracion = Math.min(BASE_BLOCK * 2 ** (fallos - 1), MAX_BLOCK);
  }

  blockedKeys.set(keyModel, Date.now() + duracion);
  console.warn(`⛔ ${keyModel} en cooldown por ${Math.round(duracion / 60000)} min (${fallos} fallo(s) seguidos)`);
}

function registrarExito(keyModel) {
  failCount.delete(keyModel);
}

function getNextClient() {
  const now = Date.now();
  // Limpiar bloqueos expirados
  for (const [keyModel, until] of blockedKeys) {
    if (until <= now) {
      blockedKeys.delete(keyModel);
      failCount.delete(keyModel);
    }
  }

  // Buscar la siguiente key disponible (round-robin). Una key está
  // disponible si le queda al menos un modelo sin bloquear.
  for (let i = 0; i < groqClients.length; i++) {
    const idx = (currentKeyIndex + i) % groqClients.length;
    const tieneModeloLibre = MODELS.some(m => !blockedKeys.has(`${idx}:${m}`));
    if (tieneModeloLibre) {
      currentKeyIndex = (idx + 1) % groqClients.length;
      return { client: groqClients[idx], index: idx };
    }
  }
  return null; // todas las keys están en cooldown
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

    let fatalError = null;

    for (let attempt = 0; attempt < API_KEYS.length && !completion; attempt++) {
      const selected = getNextClient();
      if (!selected) break; // todas las keys están en cooldown

      for (const model of MODELS) {
        const keyModel = `${selected.index}:${model}`;
        if (blockedKeys.has(keyModel)) continue;

        try {
          completion = await selected.client.chat.completions.create({
            model,
            reasoning_effort: 'low',
            temperature: 0.2,
            max_tokens: 500,
            messages: [
              { role: 'user', content: message }
            ]
          });
          registrarExito(keyModel);
          break;
        } catch (err) {
          lastError = err;
          console.error(`⚠️ ${keyModel} falló: ${err.message}`);
          if (isQuotaError(err)) {
            registrarFalloCuota(keyModel, err);
            continue; // probar el siguiente modelo con la misma key
          }
          fatalError = err; // error que no es de cuota: no tiene sentido reintentar
          break;
        }
      }

      if (fatalError) break;
    }

    if (!completion && fatalError) throw fatalError;

    if (!completion) {
      // Si todas las keys están en cooldown por cuota (o acaban de
      // fallar con 429), es un problema temporal del proveedor:
      // 503 + Retry-After es más correcto que 500.
      if (!lastError || isQuotaError(lastError)) {
        const hasta = [...blockedKeys.values()].reduce((a, b) => Math.max(a, b), 0);
        const retryAfter = Math.max(1, Math.ceil((hasta - Date.now()) / 1000));
        res.set('Retry-After', String(retryAfter));
        return res.status(503).json({
          error: 'Servicio de IA saturado',
          details: 'Todas las API keys están temporalmente bloqueadas',
          retryAfter
        });
      }
      throw lastError;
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
