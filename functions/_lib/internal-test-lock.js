const LOCK_NAME = "email-preflight-shared";

const ALLOWED_SUITES = new Set([
  "preflight-safety",
  "preflight-contention"
]);

function validToken(value) {
  return (
    typeof value === "string" &&
    /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(value)
  );
}

function validSuite(value) {
  return ALLOWED_SUITES.has(value);
}

function switchesDisabled(env) {
  return (
    env?.EMAIL_PROCESSOR_ENABLED === "false" &&
    env?.EMAIL_DELIVERY_ENABLED === "false"
  );
}


// ========================================
// ACQUIRE SHARED TEST LOCK
// ========================================

export async function acquireInternalTestLock(
  env,
  suiteName
) {

  if (!env?.DB) {
    return {
      success: false,
      acquired: false,
      code: "DATABASE_UNAVAILABLE"
    };
  }

  if (!switchesDisabled(env)) {
    return {
      success: false,
      acquired: false,
      code: "TEST_SAFETY_SWITCHES_REQUIRED"
    };
  }

  if (!validSuite(suiteName)) {
    return {
      success: false,
      acquired: false,
      code: "INVALID_TEST_SUITE"
    };
  }

  const ownerToken = crypto.randomUUID();

  try {

    const result = await env.DB.prepare(`
      INSERT INTO internal_test_locks (
        lock_name,
        owner_token,
        suite_name,
        acquired_at
      )
      VALUES (?, ?, ?, CURRENT_TIMESTAMP)
      ON CONFLICT(lock_name) DO NOTHING
    `).bind(
      LOCK_NAME,
      ownerToken,
      suiteName
    ).run();

    if (result.meta?.changes === 0) {
      return {
        success: false,
        acquired: false,
        code: "INTERNAL_TEST_LOCK_HELD"
      };
    }

    if (result.meta?.changes !== 1) {
      return {
        success: false,
        acquired: false,
        code: "TEST_LOCK_ACQUISITION_UNCERTAIN",
        manualReviewRequired: true
      };
    }

    const lock = await env.DB.prepare(`
      SELECT
        lock_name,
        owner_token,
        suite_name,
        acquired_at
      FROM internal_test_locks
      WHERE lock_name = ?
        AND owner_token = ?
        AND suite_name = ?
      LIMIT 1
    `).bind(
      LOCK_NAME,
      ownerToken,
      suiteName
    ).first();

    if (!lock || !switchesDisabled(env)) {
      return {
        success: false,
        acquired: false,
        code: "TEST_LOCK_VERIFICATION_FAILED",
        manualReviewRequired: true
      };
    }

    return {
      success: true,
      acquired: true,
      code: "INTERNAL_TEST_LOCK_ACQUIRED",
      ownerToken,
      suiteName,
      acquiredAt: lock.acquired_at
    };

  } catch {

    return {
      success: false,
      acquired: false,
      code: "TEST_LOCK_ACQUISITION_ERROR",
      manualReviewRequired: true
    };
  }
}


// ========================================
// VERIFY LOCK OWNERSHIP
// ========================================

export async function verifyInternalTestLock(
  env,
  ownerToken,
  suiteName
) {

  if (
    !env?.DB ||
    !switchesDisabled(env) ||
    !validToken(ownerToken) ||
    !validSuite(suiteName)
  ) {
    return false;
  }

  try {

    const lock = await env.DB.prepare(`
      SELECT lock_name
      FROM internal_test_locks
      WHERE lock_name = ?
        AND owner_token = ?
        AND suite_name = ?
      LIMIT 1
    `).bind(
      LOCK_NAME,
      ownerToken,
      suiteName
    ).first();

    return Boolean(lock);

  } catch {

    return false;
  }
}


// ========================================
// RELEASE SHARED TEST LOCK
// ========================================

export async function releaseInternalTestLock(
  env,
  ownerToken,
  suiteName,
  options = {}
) {

  if (
    !env?.DB ||
    !validToken(ownerToken) ||
    !validSuite(suiteName)
  ) {
    return {
      success: false,
      released: false,
      code: "INVALID_TEST_LOCK_RELEASE"
    };
  }

  // Never release an uncertain execution.

  if (
    options.executionCompleted !== true ||
    options.databaseCleanupVerified !== true ||
    options.manualReviewRequired !== false ||
    !switchesDisabled(env)
  ) {
    return {
      success: false,
      released: false,
      code: "TEST_LOCK_RETAINED_FOR_REVIEW",
      manualReviewRequired: true
    };
  }

  try {

    const owned = await verifyInternalTestLock(
      env,
      ownerToken,
      suiteName
    );

    if (!owned) {
      return {
        success: false,
        released: false,
        code: "TEST_LOCK_OWNERSHIP_REJECTED",
        manualReviewRequired: true
      };
    }

    const result = await env.DB.prepare(`
      DELETE FROM internal_test_locks
      WHERE lock_name = ?
        AND owner_token = ?
        AND suite_name = ?
    `).bind(
      LOCK_NAME,
      ownerToken,
      suiteName
    ).run();

    if (result.meta?.changes !== 1) {
      return {
        success: false,
        released: false,
        code: "TEST_LOCK_RELEASE_REJECTED",
        manualReviewRequired: true
      };
    }

    return {
      success: true,
      released: true,
      code: "INTERNAL_TEST_LOCK_RELEASED"
    };

  } catch {

    return {
      success: false,
      released: false,
      code: "TEST_LOCK_RELEASE_UNCERTAIN",
      manualReviewRequired: true
    };
  }
}


// ========================================
// SAFE LOCK STATUS
// ========================================

export async function getInternalTestLockStatus(
  env
) {

  if (!env?.DB) {
    return {
      success: false,
      locked: null,
      code: "DATABASE_UNAVAILABLE"
    };
  }

  try {

    const lock = await env.DB.prepare(`
      SELECT
        lock_name,
        suite_name,
        acquired_at
      FROM internal_test_locks
      WHERE lock_name = ?
      LIMIT 1
    `).bind(
      LOCK_NAME
    ).first();

    return {
      success: true,
      locked: Boolean(lock),
      code: lock
        ? "INTERNAL_TEST_LOCK_HELD"
        : "INTERNAL_TEST_LOCK_AVAILABLE",
      suiteName: lock?.suite_name ?? null,
      acquiredAt: lock?.acquired_at ?? null
    };

  } catch {

    return {
      success: false,
      locked: null,
      code: "TEST_LOCK_STATUS_ERROR"
    };
  }
}


// ========================================
// CONFIGURATION
// ========================================

export function getInternalTestLockConfiguration() {

  return {
    version: 1,
    lockName: LOCK_NAME,
    distributed: true,
    sharedAcrossSuites: true,
    automaticExpiration: false,
    ownershipRequired: true,
    retainOnUncertainExecution: true,
    allowedSuites: [...ALLOWED_SUITES]
  };
}
