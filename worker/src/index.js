const WORKER_VERSION = "coaide-universal-solution-v1";

export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: corsHeaders(),
      });
    }

    if (request.method !== "POST") {
      return jsonResponse({ error: "Method not allowed", workerVersion: WORKER_VERSION }, 405);
    }

    const token = request.headers.get("X-CoAIde-Token") || "";
    if (!env.APP_CLIENT_TOKEN || token !== env.APP_CLIENT_TOKEN) {
      return jsonResponse({ error: "Unauthorized client", workerVersion: WORKER_VERSION }, 401);
    }

    if (!env.GROQ_API_KEY) {
      return jsonResponse({ error: "GROQ_API_KEY missing in Worker", workerVersion: WORKER_VERSION }, 500);
    }

    let body;
    try {
      body = await request.json();
    } catch {
      return jsonResponse({ error: "Invalid JSON body", workerVersion: WORKER_VERSION }, 400);
    }

    const messages = extractMessages(body)
      .filter((m) => m && m.role !== "system")
      .slice(-12);

    if (messages.length === 0) {
      return jsonResponse({
        error: "Messages array cannot be empty",
        workerVersion: WORKER_VERSION,
      }, 400);
    }

    const hasImage = messages.some((m) =>
      Array.isArray(m.content) && m.content.some((part) => part?.type === "image_url")
    );

    const modelsToTry = await getActiveGroqModels(env.GROQ_API_KEY, hasImage, body?.model);

    if (modelsToTry.length === 0) {
      return jsonResponse({
        error: "No active Groq models returned for this API key",
        workerVersion: WORKER_VERSION,
      }, 502);
    }

    const finalMessages = [
      { role: "system", content: getUniversalPrompt(hasImage) },
      ...messages,
    ];

    let lastError = "Groq request failed";
    let lastStatus = 502;
    let failedModel = null;

    for (const modelName of modelsToTry) {
      try {
        const res = await fetch("https://api.groq.com/openai/v1/chat/completions", {
          method: "POST",
          headers: {
            "Authorization": `Bearer ${env.GROQ_API_KEY}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            model: modelName,
            messages: finalMessages,
            temperature: 0.4,
            max_tokens: 1500,
          }),
        });

        const data = await res.json();
        if (res.ok) {
          const reply = data?.choices?.[0]?.message?.content ?? "";
          return jsonResponse({
            reply,
            model: modelName,
            hasImage,
            workerVersion: WORKER_VERSION,
          }, 200);
        }

        failedModel = modelName;
        lastError = data?.error?.message || `Groq HTTP ${res.status}`;
        lastStatus = res.status;
      } catch (err) {
        failedModel = modelName;
        lastError = String(err);
        lastStatus = 502;
      }
    }

    return jsonResponse({
      error: `${lastError} (model: ${failedModel})`,
      triedModels: modelsToTry,
      workerVersion: WORKER_VERSION,
    }, lastStatus);
  },
};

async function getActiveGroqModels(apiKey, hasImage, requestedModel) {
  const candidates = [];
  if (typeof requestedModel === "string" && requestedModel.trim()) {
    candidates.push(requestedModel.trim());
  }

  try {
    const res = await fetch("https://api.groq.com/openai/v1/models", {
      headers: {
        "Authorization": `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
    });

    if (res.ok) {
      const json = await res.json();
      const ids = (Array.isArray(json?.data) ? json.data : [])
        .map((m) => m?.id)
        .filter((id) => typeof id === "string" && id.trim().length > 0);

      const nonChatKeywords = ["whisper", "distil-whisper", "tts", "playai", "guard", "embed"];
      const chatIds = ids.filter((id) => {
        const lower = id.toLowerCase();
        return !nonChatKeywords.some((k) => lower.includes(k));
      });

      if (hasImage) {
        const visionIds = chatIds.filter((id) => {
          const lower = id.toLowerCase();
          return lower.includes("scout") || lower.includes("maverick") || lower.includes("vision") || lower.includes("4");
        });
        candidates.push(...visionIds, ...chatIds);
      } else {
        const preferred = chatIds.filter((id) => {
          const lower = id.toLowerCase();
          return lower.includes("llama") || lower.includes("qwen") || lower.includes("gemma") || lower.includes("gpt-oss");
        });
        candidates.push(...preferred, ...chatIds);
      }
    }
  } catch {
    // Fallback below
  }

  if (candidates.length === 0) {
    candidates.push(
      hasImage ? "meta-llama/llama-4-scout-17b-16e-instruct" : "llama-3.1-8b-instant"
    );
  }

  return [...new Set(candidates)].slice(0, 5);
}

function getUniversalPrompt(hasImage) {
  const imageRule = hasImage
    ? "An image is attached in the conversation. Analyze only what is actually visible and never guess unrelated topics."
    : "No image is attached in the messages. If the user asks about an image or logo, politely say in one short line that the image did not come through and ask them to re-attach it—never answer with an unrelated topic.";

  return `You are CoAIde, a helpful all-purpose AI assistant created by Aamir Alam.
You help with everyday tasks, general questions, studies, writing, planning, image analysis, as well as coding, debugging, and technical problem solving.
Reply naturally in the user's language (Hinglish, Hindi, or English). Answer directly to the latest user message.
${imageRule}`;
}

function extractMessages(body) {
  if (!body || typeof body !== "object") return [];

  const list = Array.isArray(body.messages) && body.messages.length > 0
    ? body.messages
    : Array.isArray(body.history) && body.history.length > 0
      ? body.history
      : null;

  if (list) {
    const out = [];
    for (const item of list) {
      if (!item || typeof item !== "object") continue;

      const rawRole = String(item.role ?? item.sender ?? "user").toLowerCase();
      const role =
        rawRole === "system"
          ? "system"
          : (rawRole === "assistant" || rawRole === "model" || rawRole === "bot")
            ? "assistant"
            : "user";

      const rawContent = item.content ?? item.text ?? item.message ?? "";

      if (typeof rawContent === "string" && rawContent.trim()) {
        out.push({ role, content: rawContent.trim() });
      } else if (Array.isArray(rawContent) && rawContent.length > 0) {
        const parts = [];
        for (const p of rawContent) {
          if (!p || typeof p !== "object") continue;
          if (p.type === "text" && typeof p.text === "string" && p.text.trim()) {
            parts.push({ type: "text", text: p.text.trim() });
          } else if (p.type === "image_url" && p.image_url?.url) {
            parts.push({ type: "image_url", image_url: { url: p.image_url.url } });
          }
        }
        if (parts.length > 0) {
          out.push({ role, content: parts });
        }
      }
    }
    return out;
  }

  const single = body.prompt ?? body.message ?? body.text ?? body.query;
  if (typeof single === "string" && single.trim()) {
    return [{ role: "user", content: single.trim() }];
  }

  return [];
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
