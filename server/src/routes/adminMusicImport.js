import express from "express";
import { createRateLimiter } from "../middleware/rateLimit.js";
import { isValidObjectId } from "../utils/security.js";
import { getMusicImportManager } from "../services/musicImportService.js";

export function createAdminMusicImportRouter(s3) {
  const router = express.Router();
  const manager = getMusicImportManager(s3);

  const importActionLimiter = createRateLimiter({
    prefix: "admin_url_import",
    windowMs: 60 * 1000,
    max: 30,
    message: "Too many URL import actions in one minute. Please wait briefly.",
  });

  function isLocalRequestHost(req) {
    const h = String(req.hostname || "").toLowerCase();
    return h === "localhost" || h === "127.0.0.1" || h === "::1";
  }

  /**
   * GET /api/admin/music/imports/capabilities
   */
  router.get("/capabilities", async (req, res, next) => {
    try {
      const caps = await manager.getCapabilities(
        req.query?.workerUrl || "",
        isLocalRequestHost(req)
      );
      return res.json(caps);
    } catch (err) {
      if (err.status) return res.status(err.status).json({ message: err.message });
      return next(err);
    }
  });

  /**
   * POST /api/admin/music/imports/probe
   * Validates URLs (SSRF/protocol), checks duplicates, and peeks lightweight metadata
   */
  router.post("/probe", importActionLimiter, async (req, res, next) => {
    try {
      const urls = req.body?.urls;
      if (!Array.isArray(urls) || urls.length === 0) {
        return res.status(400).json({ message: "Provide a non-empty urls array." });
      }
      const results = await manager.probeUrls(urls);
      return res.json({ results });
    } catch (err) {
      return next(err);
    }
  });

  /**
   * POST /api/admin/music/imports/batches
   * Starts a persisted concurrency-bounded URL import batch
   */
  router.post("/batches", importActionLimiter, async (req, res, next) => {
    try {
      const { items, defaults, concurrency, workerUrl } = req.body || {};
      const snapshot = await manager.createAndStartBatch({
        items,
        defaults,
        concurrency,
        workerUrl: workerUrl || "",
        allowLocalDevOverride: isLocalRequestHost(req),
      });
      return res.status(201).json(snapshot);
    } catch (err) {
      if (err.status) {
        return res.status(err.status).json({ message: err.message });
      }
      return next(err);
    }
  });

  /**
   * GET /api/admin/music/imports/batches
   */
  router.get("/batches", async (req, res, next) => {
    try {
      const batches = await manager.listRecentBatches(req.query.limit || 8);
      return res.json({ batches });
    } catch (err) {
      return next(err);
    }
  });

  /**
   * GET /api/admin/music/imports/batches/:batchId
   */
  router.get("/batches/:batchId", async (req, res, next) => {
    try {
      const snap = await manager.getBatchSnapshot(req.params.batchId);
      if (!snap) {
        return res.status(404).json({ message: "Import batch not found." });
      }
      return res.json(snap);
    } catch (err) {
      return next(err);
    }
  });

  /**
   * GET /api/admin/music/imports/batches/:batchId/events
   * Real-time Server-Sent Events stream for live batch & per-job progress
   */
  router.get("/batches/:batchId/events", async (req, res, next) => {
    try {
      const { batchId } = req.params;
      const snapshot = await manager.getBatchSnapshot(batchId);
      if (!snapshot) {
        return res.status(404).json({ message: "Import batch not found." });
      }

      res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
      res.setHeader("Cache-Control", "no-cache, no-transform");
      res.setHeader("Connection", "keep-alive");
      res.setHeader("X-Accel-Buffering", "no");
      if (typeof res.flushHeaders === "function") res.flushHeaders();

      const writeEvent = (eventName, payload) => {
        res.write(`event: ${eventName}\n`);
        res.write(`data: ${JSON.stringify(payload)}\n\n`);
      };

      writeEvent("snapshot", snapshot);

      if (snapshot.isFinished) {
        writeEvent("batch_complete", snapshot);
        return res.end();
      }

      const channel = `batch:${batchId}`;
      let closed = false;
      let keepAliveTimer = null;

      const cleanupStream = () => {
        if (closed) return;
        closed = true;
        if (keepAliveTimer) clearInterval(keepAliveTimer);
        manager.off(channel, onUpdate);
      };

      const onUpdate = (payload) => {
        if (closed || res.writableEnded) return;
        writeEvent(payload.type || "job_update", payload);
        if (payload.type === "batch_complete" || payload.isFinished) {
          cleanupStream();
          res.end();
        }
      };

      manager.on(channel, onUpdate);

      keepAliveTimer = setInterval(() => {
        if (!closed && !res.writableEnded) res.write(": ping\n\n");
      }, 15000);

      req.on("close", cleanupStream);

      // Re-check after subscribing to close any race window
      const latest = await manager.getBatchSnapshot(batchId);
      if (latest?.isFinished && !closed) {
        onUpdate({ type: "batch_complete", ...latest });
      }
    } catch (err) {
      return next(err);
    }
  });

  /**
   * POST /api/admin/music/imports/batches/:batchId/cancel
   */
  router.post("/batches/:batchId/cancel", importActionLimiter, async (req, res, next) => {
    try {
      const snap = await manager.cancelRemainingInBatch(req.params.batchId);
      if (!snap) return res.status(404).json({ message: "Import batch not found." });
      return res.json(snap);
    } catch (err) {
      return next(err);
    }
  });

  /**
   * POST /api/admin/music/imports/batches/:batchId/resume
   */
  router.post("/batches/:batchId/resume", importActionLimiter, async (req, res, next) => {
    try {
      const snap = await manager.resumeBatch(req.params.batchId);
      if (!snap) return res.status(404).json({ message: "Import batch not found." });
      return res.json(snap);
    } catch (err) {
      return next(err);
    }
  });

  /**
   * POST /api/admin/music/imports/jobs/:jobId/cancel
   */
  router.post("/jobs/:jobId/cancel", importActionLimiter, async (req, res, next) => {
    try {
      if (!isValidObjectId(req.params.jobId)) {
        return res.status(404).json({ message: "Import job not found." });
      }
      const job = await manager.cancelJob(req.params.jobId);
      if (!job) return res.status(404).json({ message: "Import job not found." });
      return res.json({ job });
    } catch (err) {
      return next(err);
    }
  });

  /**
   * POST /api/admin/music/imports/jobs/:jobId/retry
   */
  router.post("/jobs/:jobId/retry", importActionLimiter, async (req, res, next) => {
    try {
      if (!isValidObjectId(req.params.jobId)) {
        return res.status(404).json({ message: "Import job not found." });
      }
      const job = await manager.retryJob(req.params.jobId);
      return res.json({ job });
    } catch (err) {
      if (err.status) return res.status(err.status).json({ message: err.message });
      return next(err);
    }
  });

  /**
   * PATCH /api/admin/music/imports/jobs/:jobId
   */
  router.patch("/jobs/:jobId", importActionLimiter, async (req, res, next) => {
    try {
      if (!isValidObjectId(req.params.jobId)) {
        return res.status(404).json({ message: "Import job not found." });
      }
      const job = await manager.updateJobMetadata(req.params.jobId, req.body || {});
      return res.json({ job });
    } catch (err) {
      if (err.status) return res.status(err.status).json({ message: err.message });
      return next(err);
    }
  });

  return router;
}
