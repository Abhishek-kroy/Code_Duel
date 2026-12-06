const app = require("./app");
const http = require("http");

const PORT = process.env.PORT || 4000;
const server = http.createServer(app);

const { startRoomSweeper } = require("./jobs/roomSweeper");
const { startSubmissionWorker } = require("./queue/submissionWorker");

let submissionWorker;

server.listen(PORT, () => {
  console.log(`🚀 Server running in ${process.env.NODE_ENV || "development"} mode`);
  console.log(`🚀 Listening on port ${PORT}`);
  console.log(`🏥 Health check URL: http://localhost:${PORT}/health`);

  // Start background room sweeper job
  startRoomSweeper();

  // Start BullMQ background worker for persisting code submissions to Firestore
  submissionWorker = startSubmissionWorker();
});

// Graceful shutdown
const shutdown = async (signal) => {
  console.log(`[Code_Duel_B] ${signal} received — shutting down gracefully`);
  if (submissionWorker) {
    await submissionWorker.close().catch(() => {});
  }
  server.close(() => {
    process.exit(0);
  });
};

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT",  () => shutdown("SIGINT"));
