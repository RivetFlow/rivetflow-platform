import {
  validateSimulatedDelivery,
  simulateProviderAttempt,
  validateClaimedDelivery,
  authorizeProviderAttempt
} from "./email-delivery-preflight.js";

import {
  nowISO,
  validId,
  switchesDisabled,
  requireCondition,
  safeError,
  sameState,
  createTestEnvironment,
  loadSourceConfiguration,
  verifyNoExistingFixtures,
  buildFixture,
  createFixture,
  verifyFixtureIdentity,
  loadQueue,
  noExternalEvidence,
  noAttemptRecorded,
  simulationRecorded,
  safeSimulationResponse,
  simulationSucceeded,
  blockedResponse,
  applyScenario,
  cleanupFixture
} from "./email-delivery-preflight-test.js";


// ========================================
// CONFIGURATION
// ========================================

const VERSION = 1;

const TEST_CASES = [
  {
    name: "concurrentAuthorization",
    expectedAttempts: 1
  },
  {
    name: "consentWithdrawnAfterValidation",
    scenario: "withdrawnConsent",
    expectedCode: "FINAL_ELIGIBILITY_REJECTED",
    expectedAttempts: 0
  },
  {
    name: "emailCancelledAfterValidation",
    scenario: "cancelledEmail",
    expectedCode: "DELIVERY_CLAIM_NOT_FOUND",
    expectedAttempts: 0
  },
  {
    name: "sequenceStoppedAfterValidation",
    scenario: "stoppedSequence",
    expectedCode: "SEQUENCE_NOT_ACTIVE",
    expectedAttempts: 0
  },
  {
    name: "customerRepliedAfterValidation",
    scenario: "customerAlreadyReplied",
    expectedCode: "FINAL_ELIGIBILITY_REJECTED",
    expectedAttempts: 0
  },
  {
    name: "subscriptionDisabledAfterValidation",
    scenario: "inactiveSubscription",
    expectedCode: "FINAL_ELIGIBILITY_REJECTED",
    expectedAttempts: 0
  },
  {
    name: "ownerRemovedAfterValidation",
    scenario: "removedApprovingOwner",
    expectedCode: "FINAL_ELIGIBILITY_REJECTED",
    expectedAttempts: 0
  },
  {
    name: "senderUnverifiedAfterValidation",
    scenario: "unverifiedSender",
    expectedCode: "SENDER_NOT_VERIFIED",
    expectedAttempts: 0
  }
];


// ========================================
// SAFETY HELPERS
// ========================================

function assertDisabled(env) {
  requireCondition(
    switchesDisabled(env),
    "AUTOMATION_SWITCHES_MUST_BE_DISABLED"
  );
}

function validPositiveControl(result) {
  return Boolean(
    safeSimulationResponse(result) &&
    result.success === true &&
    result.testMode === true &&
    result.simulatedAuthorization === false &&
    result.code === "DELIVERY_PREFLIGHT_PASSED"
  );
}

function validContentionRejection(result) {
  return (
    blockedResponse(
      result,
      "DELIVERY_ALREADY_ATTEMPTED"
    ) ||
    blockedResponse(
      result,
      "FINAL_ELIGIBILITY_REJECTED"
    ) ||
    blockedResponse(
      result,
      "PROVIDER_AUTHORIZATION_REJECTED"
    )
  );
}

function summarizeResult(result) {
  return {
    success: result?.success === true,
    code: typeof result?.code === "string"
      ? result.code
      : null,
    providerAuthorized:
      result?.providerAuthorized === true,
    simulatedAuthorization:
      result?.simulatedAuthorization === true,
    emailSent:
      result?.emailSent === true
  };
}


// ========================================
// CONCURRENT AUTHORIZATION TEST
// ========================================

async function testConcurrentAuthorization(
  env,
  testEnv,
  f,
  initial,
  report
) {
  assertDisabled(env);

  const results = await Promise.allSettled([
    simulateProviderAttempt(
      testEnv,
      initial,
      f.claimToken
    ),
    simulateProviderAttempt(
      testEnv,
      initial,
      f.claimToken
    )
  ]);

  report.concurrentRequests = results.length;

  report.responses = results.map(result => {
    if (result.status === "fulfilled") {
      return summarizeResult(result.value);
    }

    return {
      success: false,
      code: "AUTHORIZATION_REQUEST_REJECTED"
    };
  });

  requireCondition(
    results.every(
      result => result.status === "fulfilled"
    ),
    "CONCURRENT_REQUEST_RUNTIME_FAILURE"
  );

  const responses = results.map(
    result => result.value
  );

  requireCondition(
    responses.every(safeSimulationResponse),
    "UNSAFE_CONCURRENT_RESPONSE"
  );

  const winners = responses.filter(
    simulationSucceeded
  );

  const rejected = responses.filter(
    validContentionRejection
  );

  report.successfulAuthorizations =
    winners.length;

  report.rejectedAuthorizations =
    rejected.length;

  report.exactlyOneWinner =
    winners.length === 1 &&
    rejected.length === 1;

  requireCondition(
    report.exactlyOneWinner,
    "CONCURRENT_AUTHORIZATION_NOT_EXCLUSIVE"
  );

  const after = await loadQueue(env.DB, f);

  report.attemptCount =
    after?.attempt_count ?? null;

  report.singleAttemptVerified =
    simulationRecorded(after);

  requireCondition(
    report.singleAttemptVerified,
    "CONCURRENT_ATTEMPT_COUNT_INVALID"
  );

  // A third authorization request must
  // also be rejected without changing
  // the previously recorded attempt.

  assertDisabled(env);

  const retry = await simulateProviderAttempt(
    testEnv,
    initial,
    f.claimToken
  );

  report.retryCode = retry?.code || null;

  report.retryRejected = blockedResponse(
    retry,
    "DELIVERY_ALREADY_ATTEMPTED"
  );

  requireCondition(
    report.retryRejected,
    "DUPLICATE_AUTHORIZATION_RETRY_NOT_BLOCKED"
  );

  const finalState = await loadQueue(
    env.DB,
    f
  );

  report.databaseStateVerified = (
    simulationRecorded(finalState) &&
    sameState(after, finalState)
  );

  requireCondition(
    report.databaseStateVerified,
    "DUPLICATE_AUTHORIZATION_CHANGED_DATABASE"
  );

  report.simulatedAttempts = 1;
  report.expectedOutcomeVerified = true;

  return finalState;
}


// ========================================
// STALE VALIDATION TEST
// ========================================

async function testChangedEligibility(
  env,
  testEnv,
  f,
  initial,
  test,
  report
) {
  assertDisabled(env);

  // The initial snapshot has already
  // passed preliminary validation.
  // Change eligibility before requesting
  // final authorization.

  await applyScenario(
    env.DB,
    f,
    test.scenario
  );

  report.scenarioApplied = true;

  const changedState = await loadQueue(
    env.DB,
    f
  );

  requireCondition(
    noAttemptRecorded(changedState),
    "UNEXPECTED_ATTEMPT_BEFORE_AUTHORIZATION"
  );

  assertDisabled(env);

  // Intentionally reuse the OLD snapshot.
  // Authorization must check current
  // database eligibility independently.

  const authorization =
    await simulateProviderAttempt(
      testEnv,
      initial,
      f.claimToken
    );

  report.authorizationCode =
    authorization?.code || null;

  report.responses = [
    summarizeResult(authorization)
  ];

  requireCondition(
    safeSimulationResponse(authorization),
    "UNSAFE_STALE_AUTHORIZATION_RESPONSE"
  );

  report.staleSnapshotRejected =
    blockedResponse(
      authorization,
      test.expectedCode
    );

  const finalState = await loadQueue(
    env.DB,
    f
  );

  report.attemptCount =
    finalState?.attempt_count ?? null;

  report.databaseStateVerified = (
    noAttemptRecorded(finalState) &&
    sameState(changedState, finalState)
  );

  requireCondition(
    report.staleSnapshotRejected,
    "STALE_AUTHORIZATION_NOT_BLOCKED"
  );

  requireCondition(
    report.databaseStateVerified,
    "BLOCKED_AUTHORIZATION_CHANGED_DATABASE"
  );

  report.expectedOutcomeVerified = true;
  report.simulatedAttempts = 0;

  return finalState;
}


// ========================================
// RUN INDIVIDUAL TEST
// ========================================

async function runSingleContentionTest(
  env,
  testEnv,
  source,
  test
) {
  const db = env.DB;

  const f = buildFixture(
    source,
    test.name
  );

  const report = {
    test: test.name,
    startedAt: nowISO(),
    success: false,

    initialStateVerified: false,
    productionDeliveryBlocked: false,
    positiveControlPassed: false,

    scenarioApplied: false,
    exactlyOneWinner: false,
    singleAttemptVerified: false,
    retryRejected: false,
    staleSnapshotRejected: false,

    expectedOutcomeVerified: false,
    databaseStateVerified: false,
    zeroExternalProviderActivity: false,
    cleanupSuccessful: false,

    concurrentRequests: 0,
    successfulAuthorizations: 0,
    rejectedAuthorizations: 0,

    attemptCount: null,
    simulatedAttempts: 0,

    providerRequestsMade: 0,
    emailsSent: 0,

    manualReviewRequired: false,

    preflightCode: null,
    authorizationCode: null,
    retryCode: null,
    expectedCode: test.expectedCode || null,

    responses: [],
    error: null,
    cleanupError: null,

    fixture: {
      tenantId: f.tenantId,
      ownerId: f.ownerId,
      leadId: f.leadId,
      sequenceId: f.sequenceId,
      queueId: f.queueId
    }
  };

  let fixtureCreated = false;
  let safeToCleanup = false;

  try {

    assertDisabled(env);

    await verifyNoExistingFixtures(db);

    await createFixture(db, f);

    fixtureCreated = true;

    await verifyFixtureIdentity(db, f);

    const initial = await loadQueue(db, f);

    report.initialStateVerified = Boolean(
      initial &&
      initial.status === "processing" &&
      initial.delivery_claim_token === f.claimToken &&
      initial.approved_by === f.ownerId &&
      initial.recipient_email === f.recipientEmail &&
      noAttemptRecorded(initial)
    );

    requireCondition(
      report.initialStateVerified,
      "INITIAL_FIXTURE_STATE_INVALID"
    );

    // Confirm production authorization
    // remains disabled.

    const productionValidation =
      await validateClaimedDelivery(
        testEnv,
        initial,
        f.claimToken
      );

    const productionAuthorization =
      await authorizeProviderAttempt(
        testEnv,
        initial,
        f.claimToken
      );

    report.productionDeliveryBlocked = (
      blockedResponse(
        productionValidation,
        "DELIVERY_DISABLED"
      ) &&
      blockedResponse(
        productionAuthorization,
        "DELIVERY_DISABLED"
      )
    );

    requireCondition(
      report.productionDeliveryBlocked,
      "PRODUCTION_DELIVERY_NOT_BLOCKED"
    );

    // Every fixture must demonstrate
    // eligibility before testing.

    const positiveControl =
      await validateSimulatedDelivery(
        testEnv,
        initial,
        f.claimToken
      );

    report.preflightCode =
      positiveControl?.code || null;

    report.positiveControlPassed =
      validPositiveControl(positiveControl);

    requireCondition(
      report.positiveControlPassed,
      "POSITIVE_CONTROL_FAILED"
    );

    let finalState;

    if (
      test.name === "concurrentAuthorization"
    ) {

      report.scenarioApplied = true;

      finalState =
        await testConcurrentAuthorization(
          env,
          testEnv,
          f,
          initial,
          report
        );

    } else {

      finalState =
        await testChangedEligibility(
          env,
          testEnv,
          f,
          initial,
          test,
          report
        );

    }

    const communications = await db.prepare(`
      SELECT COUNT(*) AS total
      FROM lead_communications
      WHERE tenant_id = ?
    `).bind(
      f.tenantId
    ).first();

    report.zeroExternalProviderActivity = (
      noExternalEvidence(finalState) &&
      Number(communications?.total) === 0
    );

    requireCondition(
      report.zeroExternalProviderActivity,
      "UNEXPECTED_PROVIDER_ACTIVITY"
    );

    requireCondition(
      report.simulatedAttempts ===
        test.expectedAttempts,
      "UNEXPECTED_SIMULATED_ATTEMPT_COUNT"
    );

    assertDisabled(env);

    safeToCleanup = true;

  } catch (error) {

    report.error = safeError(error);
    report.manualReviewRequired = true;

  } finally {

    // Preserve failed or uncertain
    // fixtures for manual investigation.

    if (
      fixtureCreated &&
      safeToCleanup &&
      switchesDisabled(env)
    ) {

      try {

        report.cleanupSuccessful =
          await cleanupFixture(
            db,
            f,
            test.expectedAttempts
          );

        await verifyNoExistingFixtures(db);

      } catch (error) {

        report.cleanupSuccessful = false;
        report.manualReviewRequired = true;
        report.cleanupError = safeError(error);

      }

    } else {

      report.manualReviewRequired = true;

    }

    report.success = Boolean(
      report.initialStateVerified &&
      report.productionDeliveryBlocked &&
      report.positiveControlPassed &&
      report.scenarioApplied &&
      report.expectedOutcomeVerified &&
      report.databaseStateVerified &&
      report.zeroExternalProviderActivity &&
      report.cleanupSuccessful &&
      !report.manualReviewRequired &&
      report.error === null &&
      report.cleanupError === null
    );

    report.completedAt = nowISO();

  }

  return report;
}


// ========================================
// MAIN CONTENTION TEST SUITE
// ========================================

export async function runPreflightContentionTests(
  env,
  options = {}
) {
  const report = {
    version: VERSION,
    testMode: true,
    success: false,

    code: "PREFLIGHT_CONTENTION_NOT_STARTED",

    startedAt: nowISO(),

    processorEnabled:
      env?.EMAIL_PROCESSOR_ENABLED === "true",

    deliveryEnabled:
      env?.EMAIL_DELIVERY_ENABLED === "true",

    totalTests: TEST_CASES.length,
    completedTests: 0,
    passedTests: 0,
    failedTests: 0,

    simulatedAttempts: 0,
    cleanupFailures: 0,

    providerRequestsMade: 0,
    emailsSent: 0,

    databaseCleanupVerified: false,
    safetySwitchesVerified: false,
    manualReviewRequired: false,

    tests: [],
    error: null
  };

  try {

    assertDisabled(env);

    requireCondition(
      Boolean(env?.DB),
      "DATABASE_UNAVAILABLE"
    );

    requireCondition(
      options.testMode === true &&
      options.confirmContentionTest === true,
      "TEST_CONFIRMATION_REQUIRED"
    );

    requireCondition(
      validId(options.tenantId) &&
      validId(options.ownerId),
      "INVALID_TEST_OWNER"
    );

    requireCondition(
      !options.tenantId.startsWith(
        "preflight-test-"
      ) &&
      !options.ownerId.startsWith(
        "preflight-test-"
      ),
      "INVALID_SOURCE_TENANT"
    );

    await verifyNoExistingFixtures(env.DB);

    const source =
      await loadSourceConfiguration(
        env.DB,
        options.tenantId,
        options.ownerId
      );

    const testEnv =
      createTestEnvironment(env);

    for (const test of TEST_CASES) {

      assertDisabled(env);

      const result =
        await runSingleContentionTest(
          env,
          testEnv,
          source,
          test
        );

      report.tests.push(result);
      report.completedTests++;

      report.simulatedAttempts +=
        result.simulatedAttempts;

      if (result.success) {
        report.passedTests++;
      } else {
        report.failedTests++;
      }

      if (!result.cleanupSuccessful) {
        report.cleanupFailures++;
      }

      if (result.manualReviewRequired) {
        report.manualReviewRequired = true;
      }

      // Stop immediately after any
      // failed or uncertain result.

      if (!result.success) {
        break;
      }

    }

    if (
      report.completedTests === TEST_CASES.length &&
      report.passedTests === TEST_CASES.length &&
      report.failedTests === 0 &&
      report.cleanupFailures === 0 &&
      report.simulatedAttempts === 1 &&
      report.manualReviewRequired === false
    ) {

      await verifyNoExistingFixtures(env.DB);

      report.databaseCleanupVerified = true;

    }

    report.safetySwitchesVerified =
      switchesDisabled(env);

    report.success = Boolean(
      report.completedTests === TEST_CASES.length &&
      report.passedTests === TEST_CASES.length &&
      report.failedTests === 0 &&
      report.cleanupFailures === 0 &&
      report.simulatedAttempts === 1 &&
      report.databaseCleanupVerified &&
      report.safetySwitchesVerified &&
      !report.manualReviewRequired
    );

    report.code = report.success
      ? "PREFLIGHT_CONTENTION_TESTS_PASSED"
      : "PREFLIGHT_CONTENTION_TESTS_FAILED";

  } catch (error) {

    report.success = false;
    report.error = safeError(error);
    report.code = report.error;
    report.manualReviewRequired = true;

  } finally {

    report.completedAt = nowISO();

  }

  return report;
}


// ========================================
// TEST CONFIGURATION
// ========================================

export function getPreflightContentionConfiguration() {
  return {
    version: VERSION,
    testMode: true,

    totalTests: TEST_CASES.length,
    expectedSimulatedAttempts: 1,

    requiresBothAutomationSwitchesDisabled: true,

    concurrentAuthorizationTest: true,
    duplicateAuthorizationRetryTest: true,
    staleValidationTests: true,

    isolatedSyntheticTenants: true,
    isolatedSyntheticUsers: true,
    reservedRecipientsOnly: true,

    providerCredentialsAvailable: false,
    providerSendingImplemented: false,

    preservesFailedFixtures: true,
    stopOnFirstFailure: true,

    distributedSuiteLockImplemented: false,
    independentDatabaseVerificationRequired: true,

    tests: TEST_CASES.map(test => ({
      name: test.name,
      expectedAttempts: test.expectedAttempts,
      expectedCode: test.expectedCode || null
    }))
  };
}
