export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: corsHeaders(),
      });
    }

    if (request.method !== "POST") {
      return jsonResponse({ error: "Method not allowed" }, 405);
    }

    const clientToken = request.headers.get("X-CoAIde-Token") || "";
    if (!env.APP_CLIENT_TOKEN || clientToken !== env.APP_CLIENT_TOKEN) {
      return jsonResponse({ error: "Unauthorized client" }, 401);
    }

    if (!env.GROQ_API_KEY) {
      return jsonResponse({ error: "Server API key not configured" }, 500);
    }

    let body;
    try {
      body = await request.json();
    } catch {
      return jsonResponse({ error: "Invalid JSON body" }, 400);
    }

    const rawRequestedModel = typeof body.model === "string" && body.model.trim()
      ? body.model.trim()
      : null;

    // Ignore deprecated/broken model if sent by client
    const requestedModel =
      rawRequestedModel && rawRequestedModel.toLowerCase() !== "llama-3.3-70b-versatile"
        ? rawRequestedModel
        : null;

    const mode = typeof body.mode === "string" ? body.mode.toLowerCase() : "auto";
    const maxTokens = typeof body.max_tokens === "number" && body.max_tokens > 0
      ? Math.min(body.max_tokens, 4096)
      : 2048;

    const extractedMessages = extractIncomingMessages(body);
    const nonSystemMessages = extractedMessages.filter((m) => m && m.role !== "system");
    const trimmedMessages = sanitizeAndTrimMessages(nonSystemMessages, 20);

    if (trimmedMessages.length === 0) {
      return jsonResponse({
        error: "Messages array cannot be empty",
        receivedKeys: Object.keys(body || {}),
      }, 400);
    }

    const hasVision = trimmedMessages.some((m) =>
      Array.isArray(m.content) && m.content.some((part) => part?.type === "image_url")
    );

    const candidateModels = buildCandidateModels({
      requestedModel,
      hasVision,
      env,
    });

    const systemPrompt = buildSystemPrompt(mode);
    const finalMessages = [
      { role: "system", content: systemPrompt },
      ...trimmedMessages,
    ];

    try {
      let lastErrorData = null;
      let lastStatus = 502;

      for (const modelToUse of candidateModels) {
        const groqResponse = await fetch("https://api.groq.com/openai/v1/chat/completions", {
          method: "POST",
          headers: {
            "Authorization": `Bearer ${env.GROQ_API_KEY}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            model: modelToUse,
            messages: finalMessages,
            temperature: mode === "coding" ? 0.25 : 0.65,
            max_tokens: maxTokens,
          }),
        });

        const data = await groqResponse.json();
        if (groqResponse.ok) {
          const replyText = data?.choices?.[0]?.message?.content ?? "";
          return jsonResponse({
            reply: replyText,
            model: modelToUse,
            usage: data?.usage ?? null,
          }, 200);
        }

        lastErrorData = data;
        lastStatus = groqResponse.status;

        const errMsg = String(data?.error?.message || "").toLowerCase();
        const isModelMissing =
          groqResponse.status === 404 ||
          errMsg.includes("does not exist") ||
          errMsg.includes("decommissioned") ||
          errMsg.includes("model");

        if (!isModelMissing) {
          break;
        }
      }

      return jsonResponse({
        error: lastErrorData?.error?.message || "Groq API error",
        triedModels: candidateModels,
        details: lastErrorData,
      }, lastStatus);
    } catch (err) {
      return jsonResponse({ error: "Upstream request failed", message: String(err) }, 502);
    }
  },
};

function buildCandidateModels({ requestedModel, hasVision, env }) {
  const list = [];

  if (requestedModel) list.push(requestedModel);

  if (hasVision) {
    if (env.GROQ_VISION_MODEL) list.push(env.GROQ_VISION_MODEL);
    list.push(
      "meta-llama/llama-4-scout-17b-16e-instruct",
      "meta-llama/llama-4-maverick-17b-128e-instruct"
    );
  } else {
    const envModel =
      env.GROQ_CHAT_MODEL && env.GROQ_CHAT_MODEL.toLowerCase() !== "llama-3.3-70b-versatile"
        ? env.GROQ_CHAT_MODEL
        : null;
    if (envModel) list.push(envModel);

    list.push(
      "llama-3.1-8b-instant",
      "qwen/qwen3-32b"
    );
  }

  return [...new Set(list.filter(Boolean))];
}

function extractIncomingMessages(body) {
  if (!body || typeof body !== "object") return [];

  const candidateArrays = [
    body.messages,
    body.history,
    body.conversation,
    body.items,
  ];

  for (const arr of candidateArrays) {
    if (Array.isArray(arr) && arr.length > 0) {
      return arr.map(normalizeMessageItem).filter(Boolean);
    }
  }

  const singleText = [
    body.prompt,
    body.message,
    body.text,
    body.query,
    body.input,
  ].find((v) => typeof v === "string" && v.trim().length > 0);

  if (singleText) {
    return [{ role: "user", content: singleText.trim() }];
  }

  return [];
}

function normalizeMessageItem(item) {
  if (!item || typeof item !== "object") return null;

  const rawRole = String(item.role ?? item.sender ?? item.author ?? item.from ?? "user")
    .trim()
    .toLowerCase();

  let role = "user";
  if (rawRole === "system") {
    role = "system";
  } else if (
    rawRole === "assistant" ||
    rawRole === "model" ||
    rawRole === "bot" ||
    rawRole === "ai" ||
    rawRole === "coaide"
  ) {
    role = "assistant";
  }

  const rawContent = item.content ?? item.text ?? item.message ?? item.body ?? "";
  return { role, content: rawContent };
}

function buildSystemPrompt(mode) {
  const basePrompt = `You are CoAIde, a helpful, clear, and versatile AI assistant created by Aamir Alam.
You help users with ALL kinds of everyday tasks—learning, explanations, writing, brainstorming, planning, advice, general questions, image/file analysis—as well as programming, debugging, system design, and technical problem solving.
Guidelines:
- Respond naturally in the same language the user uses (including Hinglish, Hindi, or English).
- For general questions and daily tasks, give clear, practical, and easy-to-follow answers without forcing code unless helpful.
- For coding, bugs, or technical topics, give accurate, working code, clear steps, and concise explanations.
- Be honest when uncertain and ask a brief clarifying question only if needed.`;

  if (mode === "coding") {
    return `${basePrompt}\nCurrent focus: Prioritize clean, runnable code, exact technical explanations, and edge cases.`;
  }
  if (mode === "general") {
    return `${basePrompt}\nCurrent focus: Prioritize clear everyday explanations, structured ideas, and practical help.`;
  }
  return basePrompt;
}

function sanitizeAndTrimMessages(messages, maxCount) {
  const cleaned = [];
  for (const msg of messages) {
    if (!msg || typeof msg !== "object") continue;
    const role = msg.role === "assistant" || msg.role === "user" ? msg.role : null;
    if (!role) continue;

    if (typeof msg.content === "string") {
      const text = msg.content.trim();
      if (text.length > 0) {
        cleaned.push({ role, content: text });
      }
    } else if (Array.isArray(msg.content) && msg.content.length > 0) {
      const validParts = [];
      for (const part of msg.content) {
        if (!part || typeof part !== "object") continue;
        if (part.type === "text" && typeof part.text === "string" && part.text.trim()) {
          validParts.push({ type: "text", text: part.text.trim() });
        } else if (part.type === "image_url" && part.image_url?.url) {
          validParts.push({
            type: "image_url",
            image_url: { url: part.image_url.url },
          });
        }
      }
      if (validParts.length > 0) {
        cleaned.push({ role, content: validParts });
      }
    }
  }
  return cleaned.slice(-maxCount);
}

function corsHeaders() {
  return {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, X-CoAIde-Token",
  };
}

function jsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      "Content-Type": "application/json",
      ...corsHeaders(),
    },
  });
}
