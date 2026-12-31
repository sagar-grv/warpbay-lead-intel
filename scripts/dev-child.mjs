// A Windows child can receive the parent's shutdown request over IPC.
function stop() {
  process.emit("SIGTERM", "SIGTERM");
}
process.on("message", (message) => { if (message === "warpbay:stop") stop(); });
process.on("disconnect", stop);
