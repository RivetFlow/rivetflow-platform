import {
  isDeliveryEnabled,
  getDueDeliveryJobs,
  claimDeliveryJob,
  releaseDeliveryClaim,
  validateDeliveryJob
} from "./email-automation-delivery.js";

const TEST_QUEUE_ID =
  "c3700002-2026-4000-8000-000000000002";

const TEST_TENANT_ID =
  "75367c65-ad62-4e1f-8bf5-a270c23b081c";

const TEST_RECIPIENT =
  "bravo@rivetflow.invalid";


// ========================================
// RESULT HELPERS
// ========================================

function result(code, success, extra = {}) {

  return {

    success,

    code,

    testMode: true,

    ...extra,

    emailsSent: 0

  };

}

function isSyntheticJob(job) {

  return (

    job &&

    job.id === TEST_QUEUE_ID &&

    job.tenant_id === TEST_TENANT_ID &&

    job.recipient_email === TEST_RECIPIENT

  );

}


// ========================================
// READ CURRENT CLAIM STATE
// ========================================

async function readClaimState(db) {

  return db.prepare(`
    SELECT
      id,
      tenant_id,
      recipient_email,
      status,
      delivery_claim_token,
      processing_started_at,
      provider_request_started_at,
      provider_message_id,
      communication_id,
      attempt_count,
      sent_at
    FROM email_delivery_queue
    WHERE id = ?
      AND tenant_id = ?
      AND recipient_email = ?
    LIMIT 1
  `).bind(

    TEST_QUEUE_ID,

    TEST_TENANT_ID,

    TEST_RECIPIENT

  ).first();

}

function hasNoDeliveryActivity(row) {

  return (

    row &&

    Number(row.attempt_count) === 0 &&

    row.provider_request_started_at === null &&

    row.provider_message_id === null &&

    row.communication_id === null &&

    row.sent_at === null

  );

}

function isHeldBy(row, token) {

  return (

    row &&

    row.status === "processing" &&

    row.delivery_claim_token === token &&

    Boolean(row.processing_started_at) &&

    hasNoDeliveryActivity(row)

  );

}

function isSafelyReleased(row) {

  return (

    row &&

    row.status === "approved" &&

    row.delivery_claim_token === null &&

    row.processing_started_at === null &&

    hasNoDeliveryActivity(row)

  );

}


// ========================================
// CONTROLLED CONTENTION TEST
// ========================================

export async function runDeliveryContentionTest(env) {

  if (!isDeliveryEnabled(env)) {

    return result(

      "DELIVERY_DISABLED",

      false

    );

  }

  if (!env.DB) {

    return result(

      "DATABASE_NOT_CONFIGURED",

      false

    );

  }

  const db = env.DB;

  const startedAt = new Date().toISOString();

  const tests = {

    syntheticJobVerified: false,

    eligibilityVerified: false,

    initialStateVerified: false,

    exactlyOneClaimAcquired: false,

    exclusiveOwnershipVerified: false,

    secondClaimRejected: false,

    incorrectTokenRejected: false,

    ownershipPreserved: false,

    legitimateReleaseSuccessful: false,

    finalStateVerified: false,

    zeroDeliveryActivity: false

  };

  const tokenA = crypto.randomUUID();

  const tokenB = crypto.randomUUID();

  const incorrectToken = crypto.randomUUID();

  let job = null;

  let winningToken = null;

  let winner = null;

  let claimA = false;

  let claimB = false;

  let cleanupRequired = false;

  let failureCode = null;

  try {

    // ====================================
    // 1. VERIFY THE SYNTHETIC TEST JOB
    // ====================================

    const jobs = await getDueDeliveryJobs(

      db,

      5

    );

    if (

      jobs.length !== 1 ||

      !isSyntheticJob(jobs[0])

    ) {

      return result(

        "SYNTHETIC_JOB_NOT_ISOLATED",

        false,

        {

          jobsFound: jobs.length,

          tests

        }

      );

    }

    job = jobs[0];

    tests.syntheticJobVerified = true;


    // ====================================
    // 2. VERIFY DELIVERY ELIGIBILITY
    // ====================================

    const validation = await validateDeliveryJob(

      env,

      job

    );

    if (

      validation?.ok !== true &&

      validation?.eligible !== true &&

      validation?.success !== true

    ) {

      return result(

        "TEST_JOB_NOT_ELIGIBLE",

        false,

        { tests }

      );

    }

    tests.eligibilityVerified = true;


    // ====================================
    // 3. VERIFY INITIAL DATABASE STATE
    // ====================================

    const initialState = await readClaimState(db);

    if (!isSafelyReleased(initialState)) {

      return result(

        "INVALID_INITIAL_CLAIM_STATE",

        false,

        { tests }

      );

    }

    tests.initialStateVerified = true;


    // ====================================
    // 4. SIMULTANEOUS CLAIM ATTEMPTS
    // ====================================

    cleanupRequired = true;

    const attempts = await Promise.allSettled([

      claimDeliveryJob(

        db,

        job,

        tokenA

      ),

      claimDeliveryJob(

        db,

        job,

        tokenB

      )

    ]);

    claimA =

      attempts[0].status === "fulfilled" &&

      attempts[0].value === true;

    claimB =

      attempts[1].status === "fulfilled" &&

      attempts[1].value === true;

    if (

      attempts.some(

        item => item.status === "rejected"

      )

    ) {

      throw new Error(

        "CLAIM_ATTEMPT_ERROR"

      );

    }

    const totalClaims =

      Number(claimA) + Number(claimB);

    if (totalClaims !== 1) {

      throw new Error(

        "EXCLUSIVE_CLAIM_FAILED"

      );

    }

    tests.exactlyOneClaimAcquired = true;

    winningToken = claimA

      ? tokenA

      : tokenB;

    winner = claimA

      ? "A"

      : "B";


    // ====================================
    // 5. VERIFY EXCLUSIVE OWNERSHIP
    // ====================================

    const heldState = await readClaimState(db);

    if (!isHeldBy(heldState, winningToken)) {

      throw new Error(

        "CLAIM_OWNERSHIP_NOT_VERIFIED"

      );

    }

    tests.exclusiveOwnershipVerified = true;


    // ====================================
    // 6. RETRY WHILE CLAIM IS STILL HELD
    // ====================================

    const retryToken = crypto.randomUUID();

    const secondClaim = await claimDeliveryJob(

      db,

      job,

      retryToken

    );

    if (secondClaim !== false) {

      throw new Error(

        "SECOND_CLAIM_NOT_REJECTED"

      );

    }

    tests.secondClaimRejected = true;


    // ====================================
    // 7. ATTEMPT RELEASE WITH WRONG TOKEN
    // ====================================

    const incorrectRelease = await releaseDeliveryClaim(

      db,

      job,

      incorrectToken,

      "Incorrect token contention test."

    );

    if (incorrectRelease !== false) {

      throw new Error(

        "INCORRECT_TOKEN_NOT_REJECTED"

      );

    }

    tests.incorrectTokenRejected = true;


    // ====================================
    // 8. VERIFY ORIGINAL OWNER PRESERVED
    // ====================================

    const preservedState = await readClaimState(db);

    if (!isHeldBy(preservedState, winningToken)) {

      throw new Error(

        "ORIGINAL_OWNERSHIP_NOT_PRESERVED"

      );

    }

    tests.ownershipPreserved = true;


    // ====================================
    // 9. RELEASE USING CORRECT TOKEN
    // ====================================

    const released = await releaseDeliveryClaim(

      db,

      job,

      winningToken,

      "Controlled delivery contention test completed."

    );

    if (released !== true) {

      throw new Error(

        "LEGITIMATE_RELEASE_FAILED"

      );

    }

    tests.legitimateReleaseSuccessful = true;


    // ====================================
    // 10. VERIFY FINAL DATABASE STATE
    // ====================================

    const finalState = await readClaimState(db);

    tests.finalStateVerified =

      isSafelyReleased(finalState);

    tests.zeroDeliveryActivity =

      Boolean(hasNoDeliveryActivity(finalState));

    if (

      !tests.finalStateVerified ||

      !tests.zeroDeliveryActivity

    ) {

      throw new Error(

        "FINAL_DATABASE_STATE_INVALID"

      );

    }

    cleanupRequired = false;

  } catch (error) {

    const allowedErrors = [

      "CLAIM_ATTEMPT_ERROR",

      "EXCLUSIVE_CLAIM_FAILED",

      "CLAIM_OWNERSHIP_NOT_VERIFIED",

      "SECOND_CLAIM_NOT_REJECTED",

      "INCORRECT_TOKEN_NOT_REJECTED",

      "ORIGINAL_OWNERSHIP_NOT_PRESERVED",

      "LEGITIMATE_RELEASE_FAILED",

      "FINAL_DATABASE_STATE_INVALID"

    ];

    failureCode = allowedErrors.includes(

      error?.message

    )

      ? error.message

      : "CONTENTION_TEST_ERROR";

  } finally {

    // ====================================
    // SAFE CLEANUP
    // ====================================

    if (cleanupRequired && job) {

      try {

        const currentState =

          await readClaimState(db);

        const currentToken =

          currentState?.delivery_claim_token;

        const belongsToThisTest =

          currentToken === tokenA ||

          currentToken === tokenB;

        if (

          belongsToThisTest &&

          isHeldBy(currentState, currentToken)

        ) {

          await releaseDeliveryClaim(

            db,

            job,

            currentToken,

            "Controlled contention test cleanup."

          );

        }

      } catch {

        failureCode =

          "CONTENTION_CLEANUP_REQUIRES_REVIEW";

      }

    }

  }


  // ======================================
  // FINAL TEST REPORT
  // ======================================

  let finalState = null;

  try {

    finalState = await readClaimState(db);

  } catch {

    failureCode =

      "FINAL_STATE_READ_FAILED";

  }

  const safelyReleased =

    Boolean(isSafelyReleased(finalState));

  const allTestsPassed =

    Object.values(tests).every(

      value => value === true

    );

  const passed =

    !failureCode &&

    allTestsPassed &&

    safelyReleased;

  return result(

    passed

      ? "DELIVERY_CONTENTION_TEST_PASSED"

      : failureCode || "DELIVERY_CONTENTION_TEST_FAILED",

    passed,

    {

      startedAt,

      completedAt: new Date().toISOString(),

      queueId: TEST_QUEUE_ID,

      processorAClaimed: claimA,

      processorBClaimed: claimB,

      winningProcessor: winner,

      tests,

      safelyReleased,

      manualReviewRequired: !safelyReleased,

      deliveryAttempts:

        finalState

          ? Number(finalState.attempt_count)

          : null

    }

  );

}
