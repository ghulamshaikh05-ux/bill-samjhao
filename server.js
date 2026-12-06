require('dotenv').config();
const express = require('express');
const multer = require('multer');
const fs = require('fs');
const path = require('path');
const { GoogleGenAI } = require('@google/genai');

const app = express();
const PORT = process.env.PORT || 3000;
const MODEL = process.env.GEMINI_MODEL || 'gemini-3.8-flash';
// If the main model is busy (503), these are tried next. Comma separated in .env
const FALLBACK_MODELS = (process.env.GEMINI_FALLBACK_MODELS || 'gemini-3.6-flash,gemini-3.5-flash-lite')
  .split(',')
  .map((m) => m.trim())
  .filter(Boolean);

if (!process.env.GEMINI_API_KEY) {
  console.error('Missing GEMINI_API_KEY. Copy .env.example to .env and add your key.');
  process.exit(1);
}

const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });
const SYSTEM_PROMPT = fs.readFileSync(path.join(__dirname, 'system-prompt.txt'), 'utf8');

const ALLOWED_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'image/gif'];
const LANGUAGES = { en: 'English', 'roman-urdu': 'Roman Urdu', ur: 'Urdu' };

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024 }, // 5 MB
  fileFilter: (req, file, cb) => {
    if (ALLOWED_TYPES.includes(file.mimetype)) return cb(null, true);
    cb(new Error('Only JPG, PNG, WEBP or GIF photos are allowed.'));
  },
});

app.use(express.static(path.join(__dirname, 'public')));

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const isBusy = (err) => /503|UNAVAILABLE|overloaded|high demand/i.test(String(err.message || ''));

// Tries each model in turn. A busy model is retried once after a short wait.
async function generateWithFallback(request) {
  const models = [MODEL, ...FALLBACK_MODELS.filter((m) => m !== MODEL)];
  let lastError;
  for (const model of models) {
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        console.log(`Trying model ${model} (attempt ${attempt})`);
        return await ai.models.generateContent({ ...request, model });
      } catch (err) {
        lastError = err;
        if (!isBusy(err)) throw err;
        await sleep(2000);
      }
    }
  }
  throw lastError;
}

app.post('/api/analyze', upload.single('bill'), async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ error: 'Choose a photo of your bill first.' });
    }

    const language = LANGUAGES[req.body.language] || 'English';
    const note = (req.body.note || '').toString().slice(0, 500).trim();

    let userText = `Please analyze this bill. Reply in ${language}.`;
    if (note) userText += `\n\nExtra information from the user: ${note}`;

    const response = await generateWithFallback({
      contents: [
        {
          role: 'user',
          parts: [
            {
              inlineData: {
                mimeType: req.file.mimetype,
                data: req.file.buffer.toString('base64'),
              },
            },
            { text: userText },
          ],
        },
      ],
      config: {
        systemInstruction: SYSTEM_PROMPT,
        maxOutputTokens: 4096,
      },
    });

    const result = response.text;
    if (!result) {
      return res.status(502).json({ error: 'The AI returned an empty answer. Try a clearer photo.' });
    }
    res.json({ result });
  } catch (err) {
    console.error('Analyze error:', err.message);
    const msg = String(err.message || '');
    if (isBusy(err)) {
      return res.status(503).json({ error: 'The AI service is very busy right now. Wait a minute and press the button again.' });
    }
    if (msg.includes('429') || msg.includes('RESOURCE_EXHAUSTED')) {
      return res.status(429).json({ error: 'Free limit reached for now. Wait a minute and try again, or try again tomorrow.' });
    }
    if (msg.includes('API key') || msg.includes('403') || msg.includes('401')) {
      return res.status(500).json({ error: 'The API key was rejected. Check GEMINI_API_KEY in your .env file.' });
    }
    if (msg.includes('404')) {
      return res.status(500).json({ error: 'That model name was not found. Change GEMINI_MODEL in your .env file.' });
    }
    res.status(500).json({ error: 'The bill could not be analyzed. Please try again in a moment.' });
  }
});

// Handles upload errors (wrong file type, file too large)
app.use((err, req, res, next) => {
  const message =
    err.code === 'LIMIT_FILE_SIZE' ? 'That photo is larger than 5 MB. Choose a smaller one.' : err.message;
  res.status(400).json({ error: message });
});

app.listen(PORT, () => {
  console.log(`Bill Samjhao is running at http://localhost:${PORT}`);
});