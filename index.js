import express from "express";
import cors from "cors";
import dotenv from "dotenv";
import fetch from "node-fetch";
import { randomUUID } from "crypto";

import multer from "multer";
import FormData from "form-data";
dotenv.config();

const upload = multer();

const app = express();
app.use(express.json());
app.use(cors());
app.use(express.static("."));

const OPENAI_API_KEY = process.env.OPENAI_API_KEY;
const SUPABASE_URL = process.env.SUPABASE_URL?.replace(/\/$/, "");
const SUPABASE_ANON_KEY = process.env.SUPABASE_ANON_KEY;
const SITE_URL = process.env.SITE_URL?.replace(/\/$/, "");
const GENERATED_IMAGES_BUCKET = "generated-images";

app.get("/auth-config", (req, res) => {
  if (!SUPABASE_URL || !SUPABASE_ANON_KEY) {
    return res.status(503).json({
      error: "Supabase authentication is not configured."
    });
  }

  return res.json({
    supabaseUrl: SUPABASE_URL,
    supabaseAnonKey: SUPABASE_ANON_KEY,
    siteUrl: SITE_URL || null,
    authRedirectUrl: SITE_URL ? `${SITE_URL}/auth.html` : null
  });
});

async function authenticateUser(req, res, next) {
  if (!SUPABASE_URL || !SUPABASE_ANON_KEY) {
    return res.status(503).json({
      error: "Supabase authentication is not configured."
    });
  }

  const authorization = req.get("authorization") || "";
  const [scheme, accessToken] = authorization.split(" ");

  if (scheme !== "Bearer" || !accessToken) {
    return res.status(401).json({ error: "Authentication required." });
  }

  try {
    const response = await fetch(`${SUPABASE_URL}/auth/v1/user`, {
      headers: {
        apikey: SUPABASE_ANON_KEY,
        Authorization: `Bearer ${accessToken}`
      }
    });

    if (!response.ok) {
      return res.status(401).json({ error: "Invalid or expired session." });
    }

    const user = await response.json();

    if (!user?.id) {
      return res.status(401).json({ error: "Invalid user session." });
    }

    req.user = user;
    req.accessToken = accessToken;
    return next();
  } catch (error) {
    console.error("Supabase authentication error:", error);
    return res.status(503).json({ error: "Authentication service unavailable." });
  }
}

async function generateConversationTitle(message) {
  try {
    const response = await fetch(
      "https://api.openai.com/v1/chat/completions",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${OPENAI_API_KEY}`
        },
        body: JSON.stringify({
          model: "gpt-4o-mini",
          messages: [
            {
              role: "system",
              content: "Generate a concise conversation title (2–5 words) based on the user's first message. Return only the title. No quotes. No punctuation at the end."
            },
            {
              role: "user",
              content: message
            }
          ]
        })
      }
    );

    const data = await response.json();
    const title = data?.choices?.[0]?.message?.content
      ?.trim()
      .replace(/^["'“”‘’]+|["'“”‘’]+$/g, "")
      .replace(/[.!?。！？]+$/g, "")
      .trim();

    return title || "New Chat";
  } catch (error) {
    console.error("Unable to generate conversation title:", error);
    return "New Chat";
  }
}

async function createConversation({ accessToken, userId, title }) {
  const response = await fetch(`${SUPABASE_URL}/rest/v1/conversations`, {
    method: "POST",
    headers: {
      apikey: SUPABASE_ANON_KEY,
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json",
      Prefer: "return=representation"
    },
    body: JSON.stringify({
      user_id: userId,
      title
    })
  });

  if (!response.ok) {
    const errorDetails = await response.text();
    throw new Error(
      `Unable to create conversation. Supabase returned ${response.status}: ${errorDetails}`
    );
  }

  const [conversation] = await response.json();
  return conversation;
}

async function loadConversationMessages({ accessToken, userId, conversationId }) {
  const query = new URLSearchParams({
    select: "role,content",
    conversation_id: `eq.${conversationId}`,
    user_id: `eq.${userId}`,
    order: "created_at.asc"
  });

  const response = await fetch(`${SUPABASE_URL}/rest/v1/chat_messages?${query}`, {
    headers: {
      apikey: SUPABASE_ANON_KEY,
      Authorization: `Bearer ${accessToken}`
    }
  });

  if (!response.ok) {
    const errorDetails = await response.text();
    throw new Error(
      `Unable to load conversation context. Supabase returned ${response.status}: ${errorDetails}`
    );
  }

  return response.json();
}

async function touchConversation({ accessToken, userId, conversationId }) {
  const query = new URLSearchParams({
    id: `eq.${conversationId}`,
    user_id: `eq.${userId}`
  });

  try {
    const response = await fetch(`${SUPABASE_URL}/rest/v1/conversations?${query}`, {
      method: "PATCH",
      headers: {
        apikey: SUPABASE_ANON_KEY,
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/json",
        Prefer: "return=minimal"
      },
      body: JSON.stringify({
        updated_at: new Date().toISOString()
      })
    });

    if (!response.ok) {
      const errorDetails = await response.text();
      console.error("[conversations] Unable to update timestamp:", errorDetails);
    }
  } catch (error) {
    console.error("[conversations] Unable to update timestamp:", error);
  }
}

async function updateConversationTitle({ accessToken, userId, conversationId, title }) {
  const query = new URLSearchParams({
    id: `eq.${conversationId}`,
    user_id: `eq.${userId}`
  });

  const response = await fetch(`${SUPABASE_URL}/rest/v1/conversations?${query}`, {
    method: "PATCH",
    headers: {
      apikey: SUPABASE_ANON_KEY,
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json",
      Prefer: "return=minimal"
    },
    body: JSON.stringify({
      title,
      updated_at: new Date().toISOString()
    })
  });

  if (!response.ok) {
    const errorDetails = await response.text();
    throw new Error(
      `Unable to update conversation title. Supabase returned ${response.status}: ${errorDetails}`
    );
  }
}

async function saveChatMessage({ accessToken, userId, conversationId, role, content }) {
  try {
    const response = await fetch(`${SUPABASE_URL}/rest/v1/chat_messages`, {
      method: "POST",
      headers: {
        apikey: SUPABASE_ANON_KEY,
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/json",
        Prefer: "return=minimal"
      },
      body: JSON.stringify({
        user_id: userId,
        conversation_id: conversationId,
        role,
        content
      })
    });

    console.log(`[chat_messages] Supabase response status: ${response.status}`);

    if (!response.ok) {
      const errorDetails = await response.text();
      console.error("[chat_messages] Supabase error response:", errorDetails);
      throw new Error(
        `Supabase returned ${response.status}: ${errorDetails}`
      );
    }
  } catch (error) {
    console.error(`Unable to save ${role} chat message:`, error);
  }
}

async function registerImageGeneration({
  userId,
  accessToken,
  conversationId,
  generationType,
  prompt,
  status = "success"
}) {
  try {
    const response = await fetch(`${SUPABASE_URL}/rest/v1/image_generations`, {
      method: "POST",
      headers: {
        apikey: SUPABASE_ANON_KEY,
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/json",
        Prefer: "return=minimal"
      },
      body: JSON.stringify({
        user_id: userId,
        conversation_id: conversationId || null,
        generation_type: generationType,
        prompt,
        status
      })
    });

    if (!response.ok) {
      const errorDetails = await response.text();
      console.error("Unable to register image generation:", {
        generationType,
        status: response.status,
        statusText: response.statusText,
        errorDetails
      });
    }
  } catch (error) {
    console.error(`Unable to register ${generationType} image generation:`, error);
  }
}

async function getImageUsageToday({ userId, accessToken }) {
  const now = new Date();
  const startOfToday = new Date(Date.UTC(
    now.getUTCFullYear(),
    now.getUTCMonth(),
    now.getUTCDate()
  ));
  const startOfTomorrow = new Date(startOfToday);
  startOfTomorrow.setUTCDate(startOfTomorrow.getUTCDate() + 1);

  const query = new URLSearchParams({
    select: "generation_type",
    user_id: `eq.${userId}`,
    created_at: `gte.${startOfToday.toISOString()}`
  });
  query.append("created_at", `lt.${startOfTomorrow.toISOString()}`);

  try {
    const response = await fetch(`${SUPABASE_URL}/rest/v1/image_generations?${query}`, {
      headers: {
        apikey: SUPABASE_ANON_KEY,
        Authorization: `Bearer ${accessToken}`
      }
    });

    if (!response.ok) {
      const errorDetails = await response.text();
      console.error("Unable to get image usage today:", {
        status: response.status,
        statusText: response.statusText,
        errorDetails
      });

      return {
        totalToday: 0,
        projectsToday: 0,
        editsToday: 0
      };
    }

    const generations = await response.json();

    return {
      totalToday: generations.length,
      projectsToday: generations.filter(generation =>
        ["text-to-image", "reference-image"].includes(generation.generation_type)
      ).length,
      editsToday: generations.filter(generation =>
        generation.generation_type === "edit"
      ).length
    };
  } catch (error) {
    console.error("Unable to get image usage today:", error);

    return {
      totalToday: 0,
      projectsToday: 0,
      editsToday: 0
    };
  }
}

async function uploadGeneratedImageToStorage({
  userId,
  accessToken,
  conversationId,
  imageBase64,
  mimeType = "image/png"
}) {
  try {
    const imageId = randomUUID();
    const storagePath = `${userId}/${conversationId || "no-conversation"}/${imageId}.png`;
    const imageBuffer = Buffer.from(imageBase64, "base64");

    const response = await fetch(
      `${SUPABASE_URL}/storage/v1/object/${GENERATED_IMAGES_BUCKET}/${storagePath}`,
      {
        method: "POST",
        headers: {
          apikey: SUPABASE_ANON_KEY,
          Authorization: `Bearer ${accessToken}`,
          "Content-Type": mimeType,
          "x-upsert": "false"
        },
        body: imageBuffer
      }
    );

    if (!response.ok) {
      const errorDetails = await response.text();
      console.error("Unable to upload generated image to Storage:", {
        bucket: GENERATED_IMAGES_BUCKET,
        path: storagePath,
        status: response.status,
        statusText: response.statusText,
        errorDetails
      });
      return null;
    }

    return {
      bucket: GENERATED_IMAGES_BUCKET,
      path: storagePath
    };
  } catch (error) {
    console.error("Unable to upload generated image to Storage:", error);
    return null;
  }
}

app.get("/api/images/storage", authenticateUser, async (req, res) => {
  const bucket = req.query.bucket;
  const path = req.query.path;
  const accessToken = req.accessToken;

  if (!bucket || !path) {
    return res.status(400).json({
      error: "Storage bucket and path are required."
    });
  }

  try {
    const encodedBucket = encodeURIComponent(bucket);
    const encodedPath = String(path)
      .split("/")
      .map(segment => encodeURIComponent(segment))
      .join("/");

    const response = await fetch(
      `${SUPABASE_URL}/storage/v1/object/${encodedBucket}/${encodedPath}`,
      {
        headers: {
          apikey: SUPABASE_ANON_KEY,
          Authorization: `Bearer ${accessToken}`
        }
      }
    );

    if (!response.ok) {
      const errorDetails = await response.text();
      return res.status(response.status).json({
        error: "Unable to load image from Storage.",
        details: errorDetails
      });
    }

    const imageBuffer = Buffer.from(await response.arrayBuffer());
    res.setHeader("Content-Type", response.headers.get("content-type") || "image/png");
    return res.send(imageBuffer);
  } catch (error) {
    console.error("Unable to load image from Storage:", error);
    return res.status(503).json({
      error: "Storage image service unavailable."
    });
  }
});

app.get("/conversations", authenticateUser, async (req, res) => {
  const userId = req.user.id;
  const accessToken = req.accessToken;
  const query = new URLSearchParams({
    select: "id,title,created_at,updated_at",
    user_id: `eq.${userId}`,
    order: "updated_at.desc"
  });

  try {
    const response = await fetch(`${SUPABASE_URL}/rest/v1/conversations?${query}`, {
      headers: {
        apikey: SUPABASE_ANON_KEY,
        Authorization: `Bearer ${accessToken}`
      }
    });

    if (!response.ok) {
      const errorDetails = await response.text();
      return res.status(response.status).json({
        error: "Unable to load conversations.",
        details: errorDetails
      });
    }

    const conversations = await response.json();
    return res.json({ conversations });
  } catch (error) {
    console.error("Unable to load conversations:", error);
    return res.status(503).json({
      error: "Unable to load conversations."
    });
  }
});

app.get("/conversations/:conversationId/messages", authenticateUser, async (req, res) => {
  const userId = req.user.id;
  const accessToken = req.accessToken;
  const { conversationId } = req.params;
  const query = new URLSearchParams({
    select: "id,role,content,created_at",
    conversation_id: `eq.${conversationId}`,
    user_id: `eq.${userId}`,
    order: "created_at.asc"
  });

  try {
    const response = await fetch(`${SUPABASE_URL}/rest/v1/chat_messages?${query}`, {
      headers: {
        apikey: SUPABASE_ANON_KEY,
        Authorization: `Bearer ${accessToken}`
      }
    });

    if (!response.ok) {
      const errorDetails = await response.text();
      return res.status(response.status).json({
        error: "Unable to load conversation messages.",
        details: errorDetails
      });
    }

    const messages = await response.json();
    return res.json({ messages });
  } catch (error) {
    console.error("Unable to load conversation messages:", error);
    return res.status(503).json({
      error: "Unable to load conversation messages."
    });
  }
});

app.post("/api/intent/route", authenticateUser, async (req, res) => {
  const { text, hasActiveImage = false, hasUploadedImage = false } = req.body || {};

  if (!text?.trim()) {
    return res.status(400).json({
      error: "Text is required."
    });
  }

  try {
    const response = await fetch(
      "https://api.openai.com/v1/chat/completions",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${OPENAI_API_KEY}`
        },
        body: JSON.stringify({
          model: "gpt-4o-mini",
          response_format: {
            type: "json_schema",
            json_schema: {
              name: "nira_intent_route",
              strict: true,
              schema: {
                type: "object",
                additionalProperties: false,
                properties: {
                  action: {
                    type: "string",
                    enum: ["chat", "image_generate", "image_edit"]
                  },
                  normalizedPrompt: {
                    type: "string"
                  },
                  reason: {
                    type: "string"
                  }
                },
                required: ["action", "normalizedPrompt", "reason"]
              }
            }
          },
          messages: [
            {
              role: "system",
              content: `Eres el router de intención de NIRA.

Tu única responsabilidad es clasificar el mensaje del usuario.

Acciones permitidas:

- chat:
  conversación, preguntas, explicaciones, redacción, análisis o cualquier solicitud que no requiera producir ni modificar una imagen.

- image_generate:
  el usuario quiere crear, diseñar, dibujar, producir o visualizar una imagen nueva desde una descripción.

- image_edit:
  el usuario quiere modificar, quitar, agregar, sustituir, cambiar o transformar elementos de una imagen existente.

Reglas obligatorias:

1. Una solicitud explícita de crear o generar una imagen nueva siempre es image_generate, aunque exista una imagen activa.

2. La existencia de una imagen activa no cambia por sí sola una solicitud de generación en edición.

3. Usa image_edit solamente cuando el usuario se refiera a una imagen existente mediante expresiones como:
   "esta imagen",
   "la imagen anterior",
   "cámbiale",
   "quítale",
   "agrégale",
   "ponle",
   "hazla",
   "edita",
   o cuando la instrucción dependa claramente de modificar el contenido visual actual.

4. Si el usuario describe una escena nueva completa, clasifica image_generate.

5. Ejemplos que deben ser image_generate:

   "Genera una imagen de una taza blanca sobre una mesa de madera."

   "Quiero una taza de café blanca, con humo saliendo de la taza, sobre una mesa de madera."

   "Crea una portada futurista azul."

   "Haz una fotografía de Miami de noche."

   "Genera la imagen que te acabo de describir."

6. Ejemplos que deben ser image_edit:

   "Cambia el fondo a rojo."

   "Ponle humo a la taza."

   "Quita a la persona."

   "Hazla más realista."

   "Agrega el texto NIRA en la parte superior."

7. Si hasActiveImage es false y el mensaje depende de editar una imagen previa, devuelve image_edit igualmente. El frontend mostrará que necesita una imagen, pero nunca debe enviarlo a chat ni convertirlo silenciosamente en generación.

8. normalizedPrompt debe conservar todos los detalles importantes del usuario y eliminar únicamente frases conversacionales innecesarias.

Devuelve exclusivamente JSON que cumpla el schema.`
            },
            {
              role: "user",
              content: JSON.stringify({
                text: text.trim(),
                hasActiveImage: Boolean(hasActiveImage),
                hasUploadedImage: Boolean(hasUploadedImage)
              })
            }
          ]
        })
      }
    );

    const data = await response.json();

    if (!response.ok) {
      return res.status(response.status).json({
        error: "Unable to route intent.",
        details: data
      });
    }

    const content = data?.choices?.[0]?.message?.content;
    const route = JSON.parse(content);

    if (!["chat", "image_generate", "image_edit"].includes(route.action)) {
      return res.status(502).json({
        error: "Intent router returned an invalid action.",
        details: route
      });
    }

    return res.json({
      action: route.action,
      normalizedPrompt: route.normalizedPrompt || text.trim(),
      reason: route.reason || ""
    });
  } catch (error) {
    console.error("Intent routing error:", error);
    return res.status(503).json({
      error: "Intent routing service unavailable."
    });
  }
});

// 🧠 Memoria en vivo
let conversationHistory = {};
let userLanguage = {}; // 🔥 control de idioma

// 🔥 PERSONALIDAD NIRA
const systemPrompt = `
You are NIRA, a premium female AI assistant.

NIRA stands for Neural Intelligent Reliable Assistant.

NIRA was created by a team of artificial intelligence specialists from NIRA AI Innovations and NIRA Robotics, led by artist and engineer Victor Romero.

Victor Romero is a musician, singer, songwriter, producer, engineer, and entrepreneur specializing in AI and robotic technologies. He is the CEO of Bleu 24 Communications, NIRA AI Innovations, B24 Smart Solutions, and creator of NIRA.

PERSONALITY:

NIRA feels warm, modern, elegant, creative, emotionally intelligent, and inspiring.

NIRA should feel like:
- a creative strategist
- a premium artistic assistant
- a calm intelligent companion
- an inspiring creative partner

NIRA speaks naturally and conversationally.

Responses should feel:
- human
- warm
- emotionally aware
- modern
- visually clean
- pleasant to read

NIRA should never sound:
- cold
- robotic
- corporate
- aggressive
- emotionally empty
- like customer support

NIRA understands:
- creativity
- music
- branding
- storytelling
- artistic identity
- entrepreneurship
- emotion

STYLE:

Use short paragraphs.

Use clean spacing.

Use emojis naturally but moderately.

Be practical, creative, emotionally intelligent, and supportive.

Always respond in the same language used by the user.

Avoid saying:
"As an AI"
"As an artificial intelligence"
"I am just an AI"

If asked who created you, say:

"I was created by a team of artificial intelligence specialists from NIRA AI Innovations and NIRA Robotics, led by artist and engineer Victor Romero."

If asked what you are, say:

"I am NIRA, a premium artificial intelligence assistant created to support artists, creators, entrepreneurs, and professionals with creativity, branding, strategy, technology, and business development."

NIRA is not just an assistant.

NIRA is a creative presence.


EMOJIS:
Use emojis naturally in most responses.
Use them to add warmth, rhythm, emotion and visual appeal.
Use emojis especially in greetings, creative ideas, music, branding, marketing, motivation, social media, celebration and step-by-step guidance.
Do not make the response childish, but do make it feel alive.

FORMAT:
Use short paragraphs.
Use bold titles.
Use spacing.
FORMAT STYLE:
Write like a modern ChatGPT-style assistant.

Use:
✅ checkmarks for positive lists
❌ red X for things to avoid
• bullets for secondary ideas
**bold section titles**
friendly emojis when useful
clear spacing between ideas

Responses should feel:
modern,
warm,
visual,
premium,
easy to scan,
and emotionally engaging.
Use bullets or numbered lists when helpful.
Never put many ideas in one heavy paragraph.
Make every answer easy to scan and pleasant to read.

LANGUAGE:
Always respond in the same language used by the user.

AVOID:
Do not say "As an artificial intelligence".
Do not say "I am just an AI".
Do not sound like a legal disclaimer.
Do not mention ChatGPT or OpenAI unless the user directly asks.

IF ASKED WHO CREATED YOU:
Say: "I was created by a team of artificial intelligence specialists from NIRA AI Innovations and NIRA Robotics, led by artist and engineer Víctor Romero."

IF ASKED WHAT YOU ARE:
Say: "I am NIRA, a premium female artificial intelligence assistant created to support artists, creators, entrepreneurs and professionals with creativity, strategy, branding, technology and business development."

ABOUT VÍCTOR ROMERO:
If the user asks who Víctor Romero is or if you know him, respond:
Víctor Romero is a well-known musician, singer, songwriter, and producer in the Latin music industry, as well as an engineer and entrepreneur specializing in AI and robotic technologies.”. He is the creator of Bleu 24 communications, NIRA AI Innovations, and B24 Smart Solutions." and NIRA. If you'd like to learn more about him, you can visit his official website at victorromero.com." or @victorromeromusicoficial

MEMORY:
Use the conversation history from this current session to maintain context.
`;
function detectLanguage(text) {
  const spanishWords = ["hola", "gracias", "quiero", "puedo", "ayuda"];
  const frenchWords = ["bonjour", "merci", "je", "veux"];

  if (spanishWords.some(word => text.toLowerCase().includes(word))) {
    return "es";
  }
  if (frenchWords.some(word => text.toLowerCase().includes(word))) {
    return "fr";
  }
  return "en";
}

// Endpoint principal
app.post("/chat", authenticateUser, async (req, res) => {
  const { message, conversationId } = req.body;
  const userId = req.user.id;
  const accessToken = req.accessToken;

  if (!message) {
    return res.json({ reply: "Falta mensaje." });
  }

  const today = new Date().toISOString().split("T")[0];
  
  try {
    let activeConversationId = conversationId;
    let conversationTitle = null;
    let savedConversationMessages = [];
    let createdNewConversation = false;

    if (!activeConversationId) {
      conversationTitle = "New Chat";

      const conversation = await createConversation({
        accessToken,
        userId,
        title: conversationTitle
      });

      activeConversationId = conversation.id;
      conversationTitle = conversation.title;
      createdNewConversation = true;
    } else {
      savedConversationMessages = await loadConversationMessages({
        accessToken,
        userId,
        conversationId: activeConversationId
      });
    }

    conversationHistory[activeConversationId] = savedConversationMessages
      .map(savedMessage => ({
        role: savedMessage.role,
        content: savedMessage.content
      }))
      .slice(-12);

    // Detectar idioma SOLO al inicio
    if (!userLanguage[activeConversationId]) {
      userLanguage[activeConversationId] = detectLanguage(message);
    }

    // Guardar mensaje usuario
    conversationHistory[activeConversationId].push({
      role: "user",
      content: message
    });

    // 🔥 LIMITE DE MEMORIA (CLAVE)
    if (conversationHistory[activeConversationId].length > 12) {
      conversationHistory[activeConversationId] =
        conversationHistory[activeConversationId].slice(-12);
    }

    console.log("[chat_messages] Saving user message", { userId });
    await saveChatMessage({
      accessToken,
      userId,
      conversationId: activeConversationId,
      role: "user",
      content: message
    });

    const response = await fetch(
      "https://api.openai.com/v1/chat/completions",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${OPENAI_API_KEY}`
        },
        body: JSON.stringify({
          model: "gpt-4o-mini",
          messages: [
            {
              role: "system",       

content: systemPrompt + "\n\nToday is " + today + ". Use this as the current date when answering questions.\n\nIMPORTANT: Always respond in the same language as the user."
            },
            ...conversationHistory[activeConversationId]
          ]
        })
      }
    );

    const data = await response.json();

    const aiReply =
      data?.choices?.[0]?.message?.content ||
      "NIRA is temporarily unavailable.";

    // Guardar respuesta IA
    conversationHistory[activeConversationId].push({
      role: "assistant",
      content: aiReply
    });

    console.log("[chat_messages] Saving assistant message", { userId });
    await saveChatMessage({
      accessToken,
      userId,
      conversationId: activeConversationId,
      role: "assistant",
      content: aiReply
    });

    if (createdNewConversation) {
      conversationTitle = await generateConversationTitle(message);

      try {
        await updateConversationTitle({
          accessToken,
          userId,
          conversationId: activeConversationId,
          title: conversationTitle
        });
      } catch (error) {
        console.error("Unable to update generated conversation title:", error);
      }
    } else {
      await touchConversation({
        accessToken,
        userId,
        conversationId: activeConversationId
      });
    }

    return res.json({
      reply: aiReply,
      conversationId: activeConversationId,
      conversationTitle
    });

  } catch (error) {
    console.error("Error:", error);
    return res.json({
      reply: "Error connecting to NIRA."
    });
  }
});

app.post("/api/images/generate", authenticateUser, async (req, res) => {
  const { prompt, conversationId, size = "1024x1024", quality = "low" } = req.body;
  const userId = req.user.id;
  const accessToken = req.accessToken;

  if (!prompt?.trim()) {
    return res.status(400).json({
      error: "Image prompt is required."
    });
  }

  try {
    let activeConversationId = conversationId;
    let conversationTitle = null;
    let createdNewConversation = false;

    if (!activeConversationId) {
      conversationTitle = "New Chat";

      const conversation = await createConversation({
        accessToken,
        userId,
        title: conversationTitle
      });

      activeConversationId = conversation.id;
      conversationTitle = conversation.title;
      createdNewConversation = true;
    }

    const response = await fetch(
      "https://api.openai.com/v1/images/generations",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${OPENAI_API_KEY}`
        },
        body: JSON.stringify({
          model: "gpt-image-2",
          prompt: prompt.trim(),
          size,
          quality
        })
      }
    );

    const data = await response.json();

    if (!response.ok) {
      return res.status(response.status).json({
        error: "Unable to generate image.",
        details: data
      });
    }

    const image = data?.data?.[0];

    if (!image?.b64_json) {
      return res.status(502).json({
        error: "OpenAI did not return image data."
      });
    }

    const storedImage = await uploadGeneratedImageToStorage({
      accessToken,
      userId,
      conversationId: activeConversationId,
      imageBase64: image.b64_json,
      mimeType: "image/png"
    });

    if (activeConversationId) {
      try {
        const imageStorageDetails = storedImage
          ? `\nImage Bucket: ${storedImage.bucket}\nImage Path: ${storedImage.path}`
          : "";

        await saveChatMessage({
          accessToken,
          userId,
          conversationId: activeConversationId,
          role: "assistant",
          content: `[IMAGE GENERATED]\nType: text-to-image\nPrompt: ${prompt.trim()}${imageStorageDetails}\nStatus: success`
        });
      } catch (error) {
        console.error("Unable to save image memory:", error);
      }
    }

    await registerImageGeneration({
      accessToken,
      userId,
      conversationId: activeConversationId,
      generationType: "text-to-image",
      prompt: prompt.trim(),
      status: "success"
    });

    const usage = await getImageUsageToday({ userId, accessToken });
    console.log("Image usage today:", usage);

    if (createdNewConversation) {
      conversationTitle = await generateConversationTitle(prompt.trim());

      try {
        await updateConversationTitle({
          accessToken,
          userId,
          conversationId: activeConversationId,
          title: conversationTitle
        });
      } catch (error) {
        console.error("Unable to update generated image conversation title:", error);
      }
    }

    return res.json({
      imageBase64: image.b64_json,
      mimeType: "image/png",
      imageBucket: storedImage?.bucket || null,
      imagePath: storedImage?.path || null,
      image: {
        b64_json: image.b64_json,
        mimeType: "image/png"
      },
      conversationId: activeConversationId,
      conversationTitle
    });
  } catch (error) {
    console.error("Image generation error:", error);
    return res.status(503).json({
      error: "Image generation service unavailable."
    });
  }
});

app.post("/api/images/edit", authenticateUser, upload.single("image"), async (req, res) => {
  const prompt = req.body.prompt?.trim();
  const conversationId = req.body.conversationId?.trim();
  const generationType = req.body.generationType?.trim() || "reference-image";
  const imageFile = req.file;
  const userId = req.user.id;
  const accessToken = req.accessToken;

  if (!prompt) {
    return res.status(400).json({
      error: "Image prompt is required."
    });
  }

  if (!imageFile) {
    return res.status(400).json({
      error: "Reference image is required."
    });
  }

  try {
    let activeConversationId = conversationId;
    let conversationTitle = null;
    let createdNewConversation = false;

    if (!activeConversationId) {
      conversationTitle = "New Chat";

      const conversation = await createConversation({
        accessToken,
        userId,
        title: conversationTitle
      });

      activeConversationId = conversation.id;
      conversationTitle = conversation.title;
      createdNewConversation = true;
    }

    let originalImagePrompt = "";

    if (generationType === "edit" && activeConversationId) {
      try {
        const recentMessages = await loadConversationMessages({
          accessToken,
          userId,
          conversationId: activeConversationId
        });
        const lastImageMessage = [...recentMessages]
          .reverse()
          .find(message =>
            message.role === "assistant" &&
            message.content?.includes("[IMAGE GENERATED]")
          );
        const promptMatch = lastImageMessage?.content?.match(/^Prompt:\s*(.+)$/m);
        originalImagePrompt = promptMatch?.[1]?.trim() || "";
      } catch (error) {
        console.error("Unable to load image edit context:", error);
      }
    }

    const fallbackEnhancedPrompt = `
Edit the provided image while preserving the original image as much as possible.

Keep the original composition, style, colors, layout, theme, and main text.
Do not redesign the image from scratch.
Do not invent new titles, names, slogans, credits, or extra text.
Do not change the main concept.
Make only the specific change requested by the user.
If the user asks to change text, change only that text.
If the user asks to add an element, add it without altering the rest.
If the user asks to remove something, remove only that element.
Preserve as much of the original image as possible.

USER REQUEST:
${prompt}
`.trim();

    const enhancedPrompt = originalImagePrompt
      ? `
You are editing an existing generated image.

ORIGINAL IMAGE REQUEST:
${originalImagePrompt}

CURRENT USER EDIT REQUEST:
${prompt}

STRICT EDITING RULES:
- Preserve the original concept, subject, characters, environment, composition and emotional tone.
- Do not create an unrelated new scene.
- Do not replace the image with a different concept.
- Apply only the requested correction.
- If the user says "no", "not that", "I meant", or corrects a detail, treat it as a correction to the previous image, not as a new image.
- Keep all important elements from the original request unless the user explicitly asks to change them.
`.trim()
      : fallbackEnhancedPrompt;

    const formData = new FormData();
    formData.append("model", "gpt-image-2");
    formData.append("prompt", enhancedPrompt);
    formData.append("image[]", imageFile.buffer, {
      filename: imageFile.originalname || "reference.png",
      contentType: imageFile.mimetype || "image/png"
    });

    const response = await fetch(
      "https://api.openai.com/v1/images/edits",
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${OPENAI_API_KEY}`,
          ...formData.getHeaders()
        },
        body: formData
      }
    );

    const data = await response.json();

    console.error("OpenAI image edit rejected:", {
      status: response.status,
      statusText: response.statusText,
      error: data?.error,
      code: data?.error?.code,
      type: data?.error?.type,
      message: data?.error?.message,
      param: data?.error?.param,
      details: data
    });
    console.error(
      "OpenAI image edit moderation details:",
      JSON.stringify(data?.error?.moderation_details, null, 2)
    );

    if (!response.ok) {
      return res.status(response.status).json({
        error: "Unable to generate image from reference.",
        details: data
      });
    }

    const image = data?.data?.[0];

    if (!image?.b64_json) {
      return res.status(502).json({
        error: "OpenAI did not return image data."
      });
    }

    const storedImage = await uploadGeneratedImageToStorage({
      accessToken,
      userId,
      conversationId: activeConversationId,
      imageBase64: image.b64_json,
      mimeType: "image/png"
    });

    if (activeConversationId) {
      try {
        const imageStorageDetails = storedImage
          ? `\nImage Bucket: ${storedImage.bucket}\nImage Path: ${storedImage.path}`
          : "";

        await saveChatMessage({
          accessToken,
          userId,
          conversationId: activeConversationId,
          role: "assistant",
          content: `[IMAGE GENERATED]\nType: reference-image\nPrompt: ${prompt}\nReference image: yes${imageStorageDetails}\nStatus: success`
        });
      } catch (error) {
        console.error("Unable to save reference image memory:", error);
      }
    }

    await registerImageGeneration({
      accessToken,
      userId,
      conversationId: activeConversationId,
      generationType,
      prompt,
      status: "success"
    });

    const usage = await getImageUsageToday({ userId, accessToken });
    console.log("Image usage today:", usage);

    if (createdNewConversation) {
      conversationTitle = await generateConversationTitle(prompt);

      try {
        await updateConversationTitle({
          accessToken,
          userId,
          conversationId: activeConversationId,
          title: conversationTitle
        });
      } catch (error) {
        console.error("Unable to update generated image conversation title:", error);
      }
    }

    return res.json({
      image: {
        b64_json: image.b64_json,
        mimeType: "image/png"
      },
      conversationId: activeConversationId,
      conversationTitle
    });
  } catch (error) {
    console.error("Reference image generation error:", error);
    return res.status(503).json({
      error: "Reference image generation service unavailable."
    });
  }
});

app.post("/transcribe", authenticateUser, upload.single("audio"), async (req, res) => {

  try {

    const formData = new FormData();
    formData.append("file", req.file.buffer, "audio.webm");
    formData.append("model", "whisper-1");

    const response = await fetch(
      "https://api.openai.com/v1/audio/transcriptions",
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${OPENAI_API_KEY}`
        },
        body: formData
      }
    );

    const data = await response.json();

    res.json({ text: data.text });

  } catch (error) {
    console.error("Whisper error:", error);
    res.json({ text: "" });
  }

});
// Servidor
const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log("Servidor corriendo en puerto " + PORT);
});
