import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const OPENROUTER_API_KEY = Deno.env.get("OPENROUTER_API_KEY")!;
const DISCORD_PUBLIC_KEY = Deno.env.get("DISCORD_PUBLIC_KEY")!;

const OPENROUTER_BASE = "https://openrouter.ai/api/v1";
const DISCORD_API_BASE = "https://discord.com/api/v10";
const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY);

// Discord requires signature verification on every request
async function verifyDiscordSignature(req: Request, body: string): Promise<boolean> {
  const signature = req.headers.get("x-signature-ed25519");
  const timestamp = req.headers.get("x-signature-timestamp");
  if (!signature || !timestamp) return false;

  try {
    const publicKeyBytes = hexToUint8Array(DISCORD_PUBLIC_KEY);
    const cryptoKey = await crypto.subtle.importKey(
      "raw", publicKeyBytes, { name: "Ed25519" }, false, ["verify"]
    );
    const messageBytes = new TextEncoder().encode(timestamp + body);
    const signatureBytes = hexToUint8Array(signature);
    return await crypto.subtle.verify("Ed25519", cryptoKey, signatureBytes, messageBytes);
  } catch {
    return false;
  }
}

function hexToUint8Array(hex: string): Uint8Array {
  const pairs = hex.match(/.{1,2}/g) ?? [];
  return new Uint8Array(pairs.map((byte) => parseInt(byte, 16)));
}

async function getEmbedding(text: string): Promise<number[]> {
  const r = await fetch(`${OPENROUTER_BASE}/embeddings`, {
    method: "POST",
    headers: { "Authorization": `Bearer ${OPENROUTER_API_KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify({ model: "openai/text-embedding-3-small", input: text }),
  });
  const d = await r.json();
  return d.data[0].embedding;
}

async function extractMetadata(text: string): Promise<Record<string, unknown>> {
  const r = await fetch(`${OPENROUTER_BASE}/chat/completions`, {
    method: "POST",
    headers: { "Authorization": `Bearer ${OPENROUTER_API_KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      model: "openai/gpt-4o-mini",
      response_format: { type: "json_object" },
      messages: [
        {
          role: "system", content: `Extract metadata from the user's captured thought. Return JSON with:
- "people": array of people mentioned (empty if none)
- "action_items": array of implied to-dos (empty if none)
- "dates_mentioned": array of dates YYYY-MM-DD (empty if none)
- "topics": array of 1-3 short topic tags (always at least one)
- "type": one of "observation", "task", "idea", "reference", "person_note"
Only extract what's explicitly there.`
        },
        { role: "user", content: text },
      ],
    }),
  });
  const d = await r.json();
  try { return JSON.parse(d.choices[0].message.content); }
  catch { return { topics: ["uncategorized"], type: "observation" }; }
}

// Send a followup after the initial deferred ACK
async function sendFollowup(applicationId: string, interactionToken: string, content: string): Promise<void> {
  await fetch(`${DISCORD_API_BASE}/webhooks/${applicationId}/${interactionToken}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ content }),
  });
}

Deno.serve(async (req: Request): Promise<Response> => {
  try {
    const rawBody = await req.text();

    // Verify the request is genuinely from Discord
    const isValid = await verifyDiscordSignature(req, rawBody);
    if (!isValid) {
      return new Response("Invalid request signature", { status: 401 });
    }

    const body = JSON.parse(rawBody);

    // Type 1 = Discord PING — required to pass endpoint verification in the dev portal
    if (body.type === 1) {
      return new Response(JSON.stringify({ type: 1 }), {
        headers: { "Content-Type": "application/json" },
      });
    }

    // Type 2 = Application command (slash command)
    if (body.type !== 2 || body.data?.name !== "capture") {
      return new Response(JSON.stringify({ type: 1 }), {
        headers: { "Content-Type": "application/json" },
      });
    }

    // Pull the "thought" option from /capture <thought>
    const thought = body.data.options?.find(
      (o: { name: string }) => o.name === "thought"
    )?.value as string;

    if (!thought || thought.trim() === "") {
      // Type 4 = immediate message response, flag 64 = ephemeral
      return new Response(
        JSON.stringify({ type: 4, data: { content: "Please provide a thought to capture.", flags: 64 } }),
        { headers: { "Content-Type": "application/json" } }
      );
    }

    const applicationId = body.application_id;
    const interactionToken = body.token;

    // Type 5 = deferred response — tells Discord "working on it"
    // flag 64 = ephemeral so only the user sees the response
    // We must return this within 3 seconds, then use the webhook followup to send the real reply
    const deferredResponse = new Response(
      JSON.stringify({ type: 5, data: { flags: 64 } }),
      { headers: { "Content-Type": "application/json" } }
    );

    // Do the heavy lifting (embeddings + AI + DB) after returning the deferred ACK
    (async () => {
      try {
        const [embedding, metadata] = await Promise.all([
          getEmbedding(thought),
          extractMetadata(thought),
        ]);

        const { error } = await supabase.from("thoughts").insert({
          content: thought,
          embedding,
          metadata: {
            ...metadata,
            source: "discord",
            discord_user_id: body.member?.user?.id ?? body.user?.id,
          },
        });

        if (error) {
          console.error("Supabase insert error:", error);
          await sendFollowup(applicationId, interactionToken, `❌ Failed to capture: ${error.message}`);
          return;
        }

        const meta = metadata as Record<string, unknown>;
        let confirmation = `✅ Captured as **${meta.type || "thought"}**`;
        if (Array.isArray(meta.topics) && meta.topics.length > 0)
          confirmation += ` — ${meta.topics.join(", ")}`;
        if (Array.isArray(meta.people) && meta.people.length > 0)
          confirmation += `\n👤 People: ${meta.people.join(", ")}`;
        if (Array.isArray(meta.action_items) && meta.action_items.length > 0)
          confirmation += `\n✔️ Action items: ${meta.action_items.join("; ")}`;

        await sendFollowup(applicationId, interactionToken, confirmation);
      } catch (err) {
        console.error("Background processing error:", err);
        await sendFollowup(applicationId, interactionToken, "❌ Something went wrong while capturing your thought.");
      }
    })();

    return deferredResponse;

  } catch (err) {
    console.error("Function error:", err);
    return new Response("error", { status: 500 });
  }
});