
import { requireTenant } from "../_lib/tenant.js";

const MODEL = "@cf/zai-org/glm-4.7-flash";

function jsonResponse(data, status = 200) {
  return Response.json(data, {
    status,
    headers: {
      "Cache-Control": "no-store",
    },
  });
}

function cleanText(value, maxLength = 1000) {
  if (typeof value !== "string") return "";

  return value.trim().slice(0, maxLength);
}

function parseList(value) {
  try {
    const parsed = JSON.parse(value || "[]");

    if (!Array.isArray(parsed)) return [];

    return parsed
      .filter(item => typeof item === "string")
      .map(item => item.trim())
      .filter(Boolean)
      .slice(0, 15);
  } catch {
    return [];
  }
}

async function hasPaidSubscriptionAccess(db, tenantId) {
  const subscription = await db.prepare(`
    SELECT status, current_period_end, grace_period_ends_at
    FROM tenant_subscriptions
    WHERE tenant_id = ?
    LIMIT 1
  `).bind(tenantId).first();

  if (!subscription) return false;

  const now = Date.now();

  if (subscription.status === "active") {
    const periodEnd = Date.parse(
      subscription.current_period_end || ""
    );

    return Number.isFinite(periodEnd) && periodEnd > now;
  }

  if (subscription.status === "past_due") {
    const graceEnd = Date.parse(
      subscription.grace_period_ends_at || ""
    );

    return Number.isFinite(graceEnd) && graceEnd > now;
  }

  return false;
}

function parseAIJson(raw) {
  const cleaned = String(raw || "")
    .replace(/<think>[\s\S]*?<\/think>/gi, "")
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();

  const start = cleaned.indexOf("{");
  const end = cleaned.lastIndexOf("}");

  if (start === -1 || end <= start) {
    throw new Error("AI did not return valid JSON.");
  }

  return JSON.parse(cleaned.slice(start, end + 1));
}

async function generateEmail(env, business, lead, purpose) {
  const systemPrompt = `
You are the professional email-writing assistant for a business.

Write personalized, natural and professional customer emails.

BUSINESS:
${business.businessName}

INDUSTRY:
${business.industry}

DESCRIPTION:
${business.description}

SERVICES:
${business.services.join("; ") || "Not specified"}

SERVICE AREA:
${business.serviceArea || "Not specified"}

COMMUNICATION TONE:
${business.tone}

BUSINESS GOALS:
${business.goals}

BUSINESS POLICIES:
${business.policies.join("; ") || "Not specified"}

CUSTOMER:
${lead.customer_name}

CUSTOMER ENQUIRY:
${lead.message || "No additional enquiry details provided."}

REQUESTED SERVICE:
${lead.service || "Not specified"}

LEAD STATUS:
${lead.status || "New"}

FOLLOW-UP PURPOSE:
${purpose}

INSTRUCTIONS:

- Write as the business, not as RivetFlow.
- Address the customer naturally by name.
- Adapt the vocabulary to the actual business industry.
- Be friendly, professional and helpful.
- Use the business's communication tone.
- Make the email relevant to the customer's actual enquiry.
- Do not invent prices, discounts, appointments, availability,
  completed work, estimates or promises.
- Do not claim that a quote has been sent unless confirmed.
- Do not invent business policies or services.
- Do not pretend the customer has already agreed to purchase.
- Do not include fake contact information.
- Keep the email concise and useful.
- Include a suitable subject line.
- Do not include markdown code fences.
- Return valid JSON only.

Use this exact JSON structure:

{
  "subject": "Email subject",
  "body": "Complete email message"
}
`;

  const result = await env.AI.run(MODEL, {
    messages: [
      {
        role: "system",
        content: "You are a precise business email writer. Return valid JSON only."
      },
      {
        role: "user",
        content: systemPrompt
      }
    ],
    max_completion_tokens: 700,
    temperature: 0.4,
    chat_template_kwargs: {
      enable_thinking: false,
      clear_thinking: true,
    },
  });

  const raw =
    result?.choices?.[0]?.message?.content ??
    result?.choices?.[0]?.text ??
    result?.response ??
    "";

  const email = parseAIJson(raw);

  const subject = cleanText(email.subject, 250);
  const body = cleanText(email.body, 10000);

  if (!subject || !body) {
    throw new Error("The generated email was incomplete.");
  }

  return { subject, body };
}

export async function onRequestOptions() {
  return new Response(null, { status: 204 });
}

export async function onRequestPost({ request, env }) {
  try {
    if (!env.DB) {
      return jsonResponse({
        success: false,
        error: "Database is unavailable.",
      }, 500);
    }

    if (!env.AI) {
      return jsonResponse({
        success: false,
        error: "AI service is not configured.",
      }, 500);
    }

    const access = await requireTenant(request, env);

    if (!access.ok) {
      return access.response;
    }

    if (access.role !== "owner") {
      return jsonResponse({
        success: false,
        error: "Business owner access is required.",
      }, 403);
    }

    let body;

    try {
      body = await request.json();
    } catch {
      return jsonResponse({
        success: false,
        error: "Invalid JSON request.",
      }, 400);
    }

    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return jsonResponse({
        success: false,
        error: "Invalid request.",
      }, 400);
    }

    const leadId = cleanText(body.leadId, 128);
    const purpose = cleanText(
      body.purpose || "Follow up on the customer's enquiry",
      500
    );

    if (!leadId) {
      return jsonResponse({
        success: false,
        error: "A lead ID is required.",
      }, 400);
    }

    const hasAccess = await hasPaidSubscriptionAccess(
      env.DB,
      access.tenantId
    );

    if (!hasAccess) {
      return jsonResponse({
        success: false,
        error: "An active paid subscription is required to generate AI emails.",
        code: "SUBSCRIPTION_REQUIRED",
      }, 403);
    }

    const lead = await env.DB.prepare(`
      SELECT
        id,
        customer_name,
        email,
        phone,
        service,
        message,
        status,
        priority,
        category,
        ai_summary,
        next_action
      FROM leads
      WHERE id = ?
        AND tenant_id = ?
      LIMIT 1
    `).bind(
      leadId,
      access.tenantId
    ).first();

    if (!lead) {
      return jsonResponse({
        success: false,
        error: "Lead not found.",
      }, 404);
    }

    if (!lead.email) {
      return jsonResponse({
        success: false,
        error: "This lead does not have an email address.",
      }, 400);
    }

    const tenant = await env.DB.prepare(`
      SELECT business_name
      FROM tenants
      WHERE id = ?
      LIMIT 1
    `).bind(access.tenantId).first();

    if (!tenant) {
      return jsonResponse({
        success: false,
        error: "Business account was not found.",
      }, 404);
    }

    const savedProfile = await env.DB.prepare(`
      SELECT
        industry,
        description,
        services,
        service_area,
        tone,
        goals,
        policies
      FROM business_profiles
      WHERE tenant_id = ?
      LIMIT 1
    `).bind(access.tenantId).first();

    const business = {
      businessName: cleanText(tenant.business_name, 120) || "Your Business",
      industry: cleanText(savedProfile?.industry, 120) || "General business",
      description: cleanText(savedProfile?.description, 500),
      services: parseList(savedProfile?.services),
      serviceArea: cleanText(savedProfile?.service_area, 200),
      tone: cleanText(savedProfile?.tone, 150) ||
        "Professional, friendly and helpful",
      goals: cleanText(savedProfile?.goals, 300),
      policies: parseList(savedProfile?.policies),
    };

    const email = await generateEmail(
      env,
      business,
      lead,
      purpose
    );

    const communicationId = crypto.randomUUID();

    await env.DB.prepare(`
      INSERT INTO lead_communications (
        id,
        tenant_id,
        lead_id,
        channel,
        direction,
        recipient_email,
        sender_email,
        subject,
        body,
        status,
        provider
      )
      VALUES (?, ?, ?, 'email', 'outbound', ?, NULL, ?, ?, 'draft', NULL)
    `).bind(
      communicationId,
      access.tenantId,
      leadId,
      lead.email,
      email.subject,
      email.body
    ).run();

    return jsonResponse({
      success: true,
      message: "AI email generated and saved as a draft.",
      communication: {
        id: communicationId,
        leadId,
        recipientEmail: lead.email,
        subject: email.subject,
        body: email.body,
        status: "draft",
      },
    }, 201);

  } catch (error) {
    console.error("Lead email generation failed:", error);

    return jsonResponse({
      success: false,
      error: "Unable to generate the email. Please try again.",
    }, 500);
  }
}
