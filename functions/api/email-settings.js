
import { requireTenant } from "../_lib/tenant.js";

const RESEND_API = "https://api.resend.com";

function jsonResponse(data, status = 200) {
  return Response.json(data, {
    status,
    headers: {
      "Cache-Control": "no-store",
    },
  });
}

function cleanText(value, maxLength = 200) {
  if (typeof value !== "string") return "";
  return value.trim().slice(0, maxLength);
}

function validEmail(value) {
  return (
    typeof value === "string" &&
    value.length <= 254 &&
    /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)
  );
}

function getDomainFromEmail(email) {
  return email.split("@")[1].toLowerCase();
}

// Read and validate the Resend secret before using it in an HTTP header.
function getResendApiKey(env) {
  if (typeof env.RESEND_API_KEY !== "string") {
    return null;
  }

  const key = env.RESEND_API_KEY.trim();

  if (!key || /[\u0000-\u0020\u007f]/.test(key)) {
    return null;
  }

  return key;
}

async function resendRequest(env, path, method = "GET", body = null) {
  const apiKey = getResendApiKey(env);

  if (!apiKey) {
    return {
      ok: false,
      status: 500,
      data: {
        message: "The Resend API key is missing or contains invalid whitespace. Update the RESEND_API_KEY secret in Cloudflare.",
      },
    };
  }

  let response;

  try {
    response = await fetch(`${RESEND_API}${path}`, {
      method,
      headers: {
        "Authorization": `Bearer ${apiKey}`,
        "Content-Type": "application/json",
        "Accept": "application/json",
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
  } catch (error) {
    console.error("Resend network request failed:", error?.message || "Unknown error");

    return {
      ok: false,
      status: 502,
      data: {
        message: "Unable to connect to Resend.",
      },
    };
  }

  let data = {};

  try {
    data = await response.json();
  } catch {
    data = {};
  }

  return {
    ok: response.ok,
    status: response.status,
    data,
  };
}

async function getSettings(db, tenantId) {
  return await db.prepare(`
    SELECT
      tenant_id,
      sender_email,
      sender_name,
      domain,
      resend_domain_id,
      verification_status,
      dns_records,
      last_checked_at
    FROM tenant_email_settings
    WHERE tenant_id = ?
    LIMIT 1
  `).bind(tenantId).first();
}

function formatSettings(settings) {
  if (!settings) {
    return {
      configured: false,
      senderEmail: "",
      senderName: "",
      domain: "",
      verificationStatus: "not_configured",
      dnsRecords: [],
      lastCheckedAt: null,
    };
  }

  let dnsRecords = [];

  try {
    dnsRecords = JSON.parse(settings.dns_records || "[]");

    if (!Array.isArray(dnsRecords)) {
      dnsRecords = [];
    }
  } catch {
    dnsRecords = [];
  }

  return {
    configured: true,
    senderEmail: settings.sender_email || "",
    senderName: settings.sender_name || "",
    domain: settings.domain || "",
    verificationStatus: settings.verification_status,
    dnsRecords,
    lastCheckedAt: settings.last_checked_at || null,
  };
}

async function saveSettings(
  db,
  tenantId,
  senderEmail,
  senderName,
  domain,
  resendDomainId,
  verificationStatus,
  dnsRecords
) {
  await db.prepare(`
    INSERT INTO tenant_email_settings (
      tenant_id,
      sender_email,
      sender_name,
      domain,
      resend_domain_id,
      verification_status,
      dns_records,
      last_checked_at,
      updated_at
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
    ON CONFLICT(tenant_id) DO UPDATE SET
      sender_email = excluded.sender_email,
      sender_name = excluded.sender_name,
      domain = excluded.domain,
      resend_domain_id = excluded.resend_domain_id,
      verification_status = excluded.verification_status,
      dns_records = excluded.dns_records,
      last_checked_at = CURRENT_TIMESTAMP,
      updated_at = CURRENT_TIMESTAMP
  `).bind(
    tenantId,
    senderEmail,
    senderName,
    domain,
    resendDomainId,
    verificationStatus,
    JSON.stringify(dnsRecords || [])
  ).run();
}

async function handleGetSettings(db, tenantId) {
  const settings = await getSettings(db, tenantId);

  return jsonResponse({
    success: true,
    settings: formatSettings(settings),
  });
}

async function handleConfigureDomain(body, db, tenantId, env) {
  const senderEmail = cleanText(body.senderEmail, 254).toLowerCase();
  const senderName = cleanText(body.senderName, 120);

  if (!validEmail(senderEmail)) {
    return jsonResponse({
      success: false,
      error: "Enter a valid business sending email address.",
    }, 400);
  }

  if (!senderName) {
    return jsonResponse({
      success: false,
      error: "Enter the name customers will see when receiving emails.",
    }, 400);
  }

  const domain = getDomainFromEmail(senderEmail);

  const existingOwner = await db.prepare(`
    SELECT tenant_id
    FROM tenant_email_settings
    WHERE lower(domain) = lower(?)
      AND tenant_id <> ?
    LIMIT 1
  `).bind(domain, tenantId).first();

  if (existingOwner) {
    return jsonResponse({
      success: false,
      error: "This sending domain is already connected to another business account.",
    }, 409);
  }

  const current = await getSettings(db, tenantId);

  if (
    current &&
    current.domain?.toLowerCase() === domain &&
    current.resend_domain_id
  ) {
    const domainResult = await resendRequest(
      env,
      `/domains/${encodeURIComponent(current.resend_domain_id)}`
    );

    if (!domainResult.ok) {
      console.error("Resend domain lookup failed:", domainResult.status);

      return jsonResponse({
        success: false,
        error: domainResult.data.message ||
          "Unable to retrieve the existing sending domain from Resend.",
      }, 502);
    }

    const domainData = domainResult.data;
    const status = cleanText(domainData.status, 40) || "pending";
    const records = Array.isArray(domainData.records)
      ? domainData.records
      : [];

    await saveSettings(
      db,
      tenantId,
      senderEmail,
      senderName,
      domain,
      current.resend_domain_id,
      status,
      records
    );

    return jsonResponse({
      success: true,
      message: "Business email settings updated.",
      settings: formatSettings(await getSettings(db, tenantId)),
    });
  }

  const createResult = await resendRequest(
    env,
    "/domains",
    "POST",
    {
      name: domain,
      region: "us-east-1",
    }
  );

  if (!createResult.ok || !createResult.data.id) {
    const providerMessage =
      typeof createResult.data.message === "string"
        ? createResult.data.message.slice(0, 500)
        : "";

    console.error(
      "Resend domain registration failed:",
      createResult.status,
      providerMessage
    );

    return jsonResponse({
      success: false,
      error: providerMessage
        ? `Resend could not register this domain: ${providerMessage}`
        : "Resend could not register this domain. Check the API key and try again.",
    }, createResult.status === 500 ? 500 : 502);
  }

  const domainId = createResult.data.id;
  const status = cleanText(createResult.data.status, 40) || "pending";
  const records = Array.isArray(createResult.data.records)
    ? createResult.data.records
    : [];

  await saveSettings(
    db,
    tenantId,
    senderEmail,
    senderName,
    domain,
    domainId,
    status,
    records
  );

  return jsonResponse({
    success: true,
    message: "Domain registered with Resend. Add the DNS records shown to verify it.",
    settings: formatSettings(await getSettings(db, tenantId)),
  });
}

async function refreshDomainStatus(db, tenantId, env) {
  const settings = await getSettings(db, tenantId);

  if (!settings?.resend_domain_id) {
    return jsonResponse({
      success: false,
      error: "No sending domain has been configured yet.",
    }, 404);
  }

  const result = await resendRequest(
    env,
    `/domains/${encodeURIComponent(settings.resend_domain_id)}`
  );

  if (!result.ok) {
    console.error("Resend status check failed:", result.status);

    return jsonResponse({
      success: false,
      error: result.data.message ||
        "Unable to check the domain verification status with Resend.",
    }, 502);
  }

  const status = cleanText(result.data.status, 40) || "pending";
  const records = Array.isArray(result.data.records)
    ? result.data.records
    : [];

  await db.prepare(`
    UPDATE tenant_email_settings
    SET
      verification_status = ?,
      dns_records = ?,
      last_checked_at = CURRENT_TIMESTAMP,
      updated_at = CURRENT_TIMESTAMP
    WHERE tenant_id = ?
  `).bind(
    status,
    JSON.stringify(records),
    tenantId
  ).run();

  return jsonResponse({
    success: true,
    message: status === "verified"
      ? "Your sending domain is verified."
      : "The latest verification status has been retrieved.",
    settings: formatSettings(await getSettings(db, tenantId)),
  });
}

async function handleVerifyDomain(db, tenantId, env) {
  const settings = await getSettings(db, tenantId);

  if (!settings?.resend_domain_id) {
    return jsonResponse({
      success: false,
      error: "Register a sending domain before requesting verification.",
    }, 400);
  }

  const verifyResult = await resendRequest(
    env,
    `/domains/${encodeURIComponent(settings.resend_domain_id)}/verify`,
    "POST",
    {}
  );

  if (!verifyResult.ok) {
    const providerMessage =
      typeof verifyResult.data.message === "string"
        ? verifyResult.data.message.slice(0, 500)
        : "";

    console.error(
      "Resend verification request failed:",
      verifyResult.status,
      providerMessage
    );

    return jsonResponse({
      success: false,
      error: providerMessage ||
        "Resend could not start domain verification. Check your DNS records and try again.",
    }, 502);
  }

  return await refreshDomainStatus(db, tenantId, env);
}

export async function onRequestOptions() {
  return new Response(null, { status: 204 });
}

export async function onRequestPost({ request, env }) {
  try {
    if (!env.DB) {
      return jsonResponse({
        success: false,
        error: "Database unavailable.",
      }, 500);
    }

    const access = await requireTenant(request, env);

    if (!access || !access.ok) {
      return access?.response || jsonResponse({
        success: false,
        error: "Authentication required.",
      }, 401);
    }

    if (access.role !== "owner") {
      return jsonResponse({
        success: false,
        error: "Business owner access required.",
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

    if (
      body.action !== "getSettings" &&
      !getResendApiKey(env)
    ) {
      return jsonResponse({
        success: false,
        error: "The Resend API key is missing or contains invalid whitespace. Check the RESEND_API_KEY secret in Cloudflare.",
      }, 500);
    }

    switch (body.action) {
      case "getSettings":
        return await handleGetSettings(env.DB, access.tenantId);

      case "configureDomain":
        return await handleConfigureDomain(
          body,
          env.DB,
          access.tenantId,
          env
        );

      case "verifyDomain":
        return await handleVerifyDomain(
          env.DB,
          access.tenantId,
          env
        );

      case "refreshStatus":
        return await refreshDomainStatus(
          env.DB,
          access.tenantId,
          env
        );

      default:
        return jsonResponse({
          success: false,
          error: "Unknown email settings action.",
        }, 400);
    }

  } catch (error) {
    console.error(
      "Business email settings error:",
      error?.message || "Unknown error"
    );

    return jsonResponse({
      success: false,
      error: "Unable to process business email settings. Check the Cloudflare function logs for details.",
    }, 500);
  }
}
