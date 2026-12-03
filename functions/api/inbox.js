
import { requireTenant } from "../_lib/tenant.js";

function jsonResponse(data, status = 200) {
  return Response.json(data, {
    status,
    headers: {
      "Cache-Control": "no-store",
    },
  });
}

export async function onRequestGet({ request, env }) {
  try {
    if (!env.DB) {
      return jsonResponse({ error: "Database unavailable." }, 500);
    }

    const access = await requireTenant(request, env);

    if (!access.ok) {
      return access.response;
    }

    if (access.role !== "owner") {
      return jsonResponse({ error: "Owner access required." }, 403);
    }

    const url = new URL(request.url);
    const status = url.searchParams.get("status");
    const limitValue = Number(url.searchParams.get("limit") || 50);
    const limit = Math.min(
      Math.max(Number.isFinite(limitValue) ? Math.floor(limitValue) : 50, 1),
      100
    );

    const allowedStatuses = ["unread", "read", "archived"];

    if (status && !allowedStatuses.includes(status)) {
      return jsonResponse({ error: "Invalid inbox status." }, 400);
    }

    let query = `
      SELECT
        inbox_messages.id,
        inbox_messages.lead_id,
        inbox_messages.from_email,
        inbox_messages.to_email,
        inbox_messages.cc,
        inbox_messages.subject,
        inbox_messages.body_text,
        inbox_messages.body_html,
        inbox_messages.attachments_json,
        inbox_messages.in_reply_to,
        inbox_messages.references_header,
        inbox_messages.status,
        inbox_messages.received_at,
        inbox_messages.created_at,
        leads.customer_name AS matched_lead_name,
        leads.email AS matched_lead_email
      FROM inbox_messages
      LEFT JOIN leads
        ON leads.id = inbox_messages.lead_id
        AND leads.tenant_id = inbox_messages.tenant_id
      WHERE inbox_messages.tenant_id = ?
    `;

    const bindings = [access.tenantId];

    if (status) {
      query += " AND inbox_messages.status = ?";
      bindings.push(status);
    }

    query += `
      ORDER BY inbox_messages.received_at DESC,
               inbox_messages.created_at DESC
      LIMIT ?
    `;

    bindings.push(limit);

    const result = await env.DB.prepare(query)
      .bind(...bindings)
      .all();

    return jsonResponse({
      success: true,
      messages: result.results || [],
    });
  } catch (error) {
    console.error("Inbox GET error:", error);
    return jsonResponse({ error: "Unable to load inbox messages." }, 500);
  }
}

export async function onRequestPatch({ request, env }) {
  try {
    if (!env.DB) {
      return jsonResponse({ error: "Database unavailable." }, 500);
    }

    const access = await requireTenant(request, env);

    if (!access.ok) {
      return access.response;
    }

    if (access.role !== "owner") {
      return jsonResponse({ error: "Owner access required." }, 403);
    }

    let body;

    try {
      body = await request.json();
    } catch {
      return jsonResponse({ error: "Invalid JSON request." }, 400);
    }

    const messageId =
      typeof body.messageId === "string" ? body.messageId.trim() : "";

    if (!messageId) {
      return jsonResponse({ error: "Message ID is required." }, 400);
    }

    const hasStatus = Object.prototype.hasOwnProperty.call(body, "status");
    const hasLeadId = Object.prototype.hasOwnProperty.call(body, "leadId");

    if (!hasStatus && !hasLeadId) {
      return jsonResponse({ error: "No changes supplied." }, 400);
    }

    const updates = [];
    const bindings = [];

    if (hasStatus) {
      const allowedStatuses = ["unread", "read", "archived"];

      if (!allowedStatuses.includes(body.status)) {
        return jsonResponse({ error: "Invalid inbox status." }, 400);
      }

      updates.push("status = ?");
      bindings.push(body.status);
    }

    if (hasLeadId) {
      let leadId = null;

      if (body.leadId !== null && body.leadId !== "") {
        if (typeof body.leadId !== "string") {
          return jsonResponse({ error: "Invalid lead ID." }, 400);
        }

        leadId = body.leadId.trim();

        if (!leadId) {
          return jsonResponse({ error: "Invalid lead ID." }, 400);
        }

        const lead = await env.DB.prepare(`
          SELECT id
          FROM leads
          WHERE id = ? AND tenant_id = ?
          LIMIT 1
        `)
          .bind(leadId, access.tenantId)
          .first();

        if (!lead) {
          return jsonResponse({
            error: "The selected lead was not found in this business.",
          }, 404);
        }
      }

      updates.push("lead_id = ?");
      bindings.push(leadId);
    }

    updates.push("updated_at = CURRENT_TIMESTAMP");

    bindings.push(messageId, access.tenantId);

    const result = await env.DB.prepare(`
      UPDATE inbox_messages
      SET ${updates.join(", ")}
      WHERE id = ? AND tenant_id = ?
    `)
      .bind(...bindings)
      .run();

    if (!result.meta || result.meta.changes === 0) {
      return jsonResponse({ error: "Inbox message not found." }, 404);
    }

    return jsonResponse({
      success: true,
      message: "Inbox message updated.",
    });
  } catch (error) {
    console.error("Inbox PATCH error:", error);
    return jsonResponse({ error: "Unable to update inbox message." }, 500);
  }
}
