/* On-screen debug log, for phones where the browser console isn't reachable.
   Long-press the "Klaar" title to show or hide it (mobile layout only).

   Deliberately a plain script loaded BEFORE the app's modules rather than a
   module itself: if any module fails to load or throws while starting up,
   none of the app's code runs, and this is what still reports the error. */
(function () {
  const logEl = document.getElementById("debug-log");
  const copyBtn = document.getElementById("debug-copy");
  const isMobile = window.matchMedia("(max-width: 768px)").matches;

  function dbg(msg) {
    console.log(msg);
    if (!isMobile || !logEl) return;
    const line = document.createElement("div");
    line.textContent = `${new Date().toLocaleTimeString()} ${msg}`;
    logEl.appendChild(line);
    logEl.scrollTop = logEl.scrollHeight;
  }
  window.klaarDebugLog = dbg;

  // Global error logging
  window.addEventListener("error", (e) => {
    const where = e.filename ? `${e.filename.split("/").pop()}:${e.lineno}:${e.colno}` : "?";
    dbg(`ERROR: ${e.message} (${where})`);
  });
  window.addEventListener("unhandledrejection", (e) => {
    dbg(`UNHANDLED REJECTION: ${e.reason?.message || e.reason}`);
  });

  copyBtn?.addEventListener("click", () => {
    const text = Array.from(logEl.querySelectorAll("div")).map((l) => l.textContent).join("\n");
    navigator.clipboard.writeText(text).then(() => {
      copyBtn.textContent = "Copied!";
      setTimeout(() => { copyBtn.textContent = "Copy"; }, 1500);
    });
  });

  // Toggle: long-press the page title
  const title = document.querySelector("header h1");
  if (isMobile && logEl && title) {
    let timer = null;
    const cancel = () => { if (timer) { clearTimeout(timer); timer = null; } };
    title.addEventListener("touchstart", () => {
      timer = setTimeout(() => {
        logEl.style.display = logEl.style.display === "none" ? "block" : "none";
        timer = null;
      }, 500);
    }, { passive: true });
    title.addEventListener("touchend", cancel);
    title.addEventListener("touchmove", cancel);
  }
})();
