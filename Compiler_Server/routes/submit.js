const crypto = require('crypto');
const express = require('express');
const { authenticateToken } = require('../services/auth');
const { createRateLimiter } = require('../middlewares/rateLimiter');
const { validateExecutionBody } = require('../middlewares/validateExecution');
const { submissionsQueue, submissionsQueueEvents } = require('../src/queues');

const router = express.Router();

const SSE_JOB_TIMEOUT_MS = Number(process.env.SSE_JOB_TIMEOUT_MS) || 60_000;

const submitRateLimiter = createRateLimiter({
  windowMs: Number(process.env.RATE_LIMIT_SUBMIT_WINDOW_MS) || 3000,
  max: Number(process.env.RATE_LIMIT_SUBMIT_MAX) || 1,
  prefix: 'rl:submit:',
  message: 'Submission rate limit reached. Please wait before submitting again.',
});

function formatJobCompletedPayload(jobId, returnvalue) {
  return {
    ...(returnvalue || {}),
    jobId,
    status: 'completed',
    persisted: returnvalue?.persisted !== false,
  };
}

async function loadOwnedJob(req, res) {
  const jobId = req.params.jobId;
  if (!jobId || typeof jobId !== 'string' || jobId.length > 128) {
    res.status(400).json({ success: false, verdict: 'Bad Request', message: 'Invalid jobId' });
    return null;
  }

  const job = await submissionsQueue.getJob(jobId);
  if (!job) {
    res.status(404).json({ success: false, verdict: 'Not Found', message: 'Submission job not found' });
    return null;
  }

  if (job.data?.userId && job.data.userId !== req.user.uid) {
    res.status(403).json({ success: false, verdict: 'Forbidden', message: 'You do not own this submission job' });
    return null;
  }

  return job;
}

/* ─────────────────────────────────────────
   POST /submit
   Enqueues submission to BullMQ for FIFO judging and returns 202 with jobId.
   Auth runs BEFORE rate limiter so keys bind to req.user.uid.
───────────────────────────────────────── */
router.post(
  '/submit',
  authenticateToken,
  submitRateLimiter,
  validateExecutionBody({ allowCustomInput: false }),
  async (req, res) => {
    const { problemId, code, language, roomId, matchId, matchType, submitCount } = req.validatedExec;
    const userId = req.user.uid;
    const jobId = `sub_${userId}_${Date.now()}_${crypto.randomUUID().slice(0, 8)}`;

    console.log(`\n📬 [Submit Route] Enqueueing submission jobId="${jobId}" userId="${userId}" problemId="${problemId}" lang="${language}"`);

    try {
      await submissionsQueue.add(
        'submit',
        {
          jobId,
          userId,
          roomId,
          matchId,
          matchType,
          language,
          code,
          problemId,
          submitCount,
        },
        { jobId }
      );

      return res.status(202).json({
        success: true,
        queued: true,
        jobId,
        status: 'queued',
        statusUrl: `/submit/${jobId}`,
        eventsUrl: `/submit/${jobId}/events`,
      });
    } catch (err) {
      console.error(`❌ [Submit Route] Failed to enqueue submission jobId=${jobId}:`, err.message);
      return res.status(503).json({
        success: false,
        verdict: 'Service Unavailable',
        message: 'Submission queue is temporarily unavailable. Please try again.',
      });
    }
  }
);

/* ─────────────────────────────────────────
   GET /submit/:jobId
   Poll endpoint returning current BullMQ state or final verdict payload.
───────────────────────────────────────── */
router.get('/submit/:jobId', authenticateToken, async (req, res) => {
  try {
    const job = await loadOwnedJob(req, res);
    if (!job) return;

    const state = await job.getState();
    if (state === 'completed') {
      return res.json(formatJobCompletedPayload(job.id, job.returnvalue));
    }
    if (state === 'failed') {
      return res.json({
        success: false,
        status: 'failed',
        jobId: job.id,
        verdict: 'Internal Error',
        message: job.failedReason || 'Submission execution failed.',
      });
    }

    return res.json({
      success: true,
      queued: true,
      status: state,
      jobId: job.id,
    });
  } catch (err) {
    console.error('[Submit Status] Error:', err.message);
    return res.status(500).json({
      success: false,
      verdict: 'Internal Error',
      message: err.message,
    });
  }
});

/* ─────────────────────────────────────────
   GET /submit/:jobId/events
   Server-Sent Events stream emitting completion/failure without HTTP polling.
───────────────────────────────────────── */
router.get('/submit/:jobId/events', authenticateToken, async (req, res) => {
  try {
    const job = await loadOwnedJob(req, res);
    if (!job) return;

    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    if (typeof res.flushHeaders === 'function') res.flushHeaders();

    let closed = false;
    const sendEvent = (event, data) => {
      if (closed) return;
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };

    let cleanup = () => {};
    const finish = (event, payload) => {
      if (closed) return;
      sendEvent(event, payload);
      closed = true;
      cleanup();
      res.end();
    };

    await submissionsQueueEvents.waitUntilReady();

    const onCompleted = ({ jobId: completedId, returnvalue }) => {
      if (completedId !== job.id) return;
      let parsed = returnvalue;
      if (typeof returnvalue === 'string') {
        try {
          parsed = JSON.parse(returnvalue);
        } catch (_) {
          parsed = {};
        }
      }
      finish('result', formatJobCompletedPayload(job.id, parsed));
    };

    const onFailed = ({ jobId: failedId, failedReason }) => {
      if (failedId !== job.id) return;
      finish('result', {
        success: false,
        status: 'failed',
        jobId: job.id,
        verdict: 'Internal Error',
        message: failedReason || 'Submission execution failed.',
      });
    };

    submissionsQueueEvents.on('completed', onCompleted);
    submissionsQueueEvents.on('failed', onFailed);

    const heartbeat = setInterval(() => {
      if (!closed) res.write(': ping\n\n');
    }, 15_000);

    const timeoutTimer = setTimeout(() => {
      finish('error', {
        success: false,
        status: 'timeout',
        jobId: job.id,
        message: 'Timed out waiting for submission result.',
      });
    }, SSE_JOB_TIMEOUT_MS);

    cleanup = () => {
      submissionsQueueEvents.off('completed', onCompleted);
      submissionsQueueEvents.off('failed', onFailed);
      clearInterval(heartbeat);
      clearTimeout(timeoutTimer);
    };

    req.on('close', () => {
      closed = true;
      cleanup();
    });

    // Re-check current state AFTER attaching listeners to close the pre-subscription race window
    const state = await job.getState();
    if (state === 'completed') {
      finish('result', formatJobCompletedPayload(job.id, job.returnvalue));
      return;
    }
    if (state === 'failed') {
      finish('result', {
        success: false,
        status: 'failed',
        jobId: job.id,
        verdict: 'Internal Error',
        message: job.failedReason || 'Submission execution failed.',
      });
      return;
    }

    sendEvent('status', { jobId: job.id, status: state });
  } catch (err) {
    console.error('[Submit SSE] Error:', err.message);
    if (!res.headersSent) {
      return res.status(500).json({ success: false, verdict: 'Internal Error', message: err.message });
    }
    res.end();
  }
});

module.exports = router;
