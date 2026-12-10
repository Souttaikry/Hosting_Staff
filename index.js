module.exports = async function vercelHandler(request, response) {
  try {
    const url = new URL(request.url, "https://" + (request.headers.host || "localhost"));
    const originalPath = url.searchParams.get("__path");
    if (originalPath) {
      url.searchParams.delete("__path");
      request.url = originalPath + url.search;
    }
    const handle = require("./server");
    await handle(request, response);
  } catch (error) {
    const status = error.statusCode || 500;
    console.error("Vercel request failed:", error.stack || error);
    if (response.headersSent) {
      response.end();
      return;
    }
    response.writeHead(status, {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    });
    response.end(JSON.stringify({
      error: status === 503 ? error.message : "Internal server error.",
    }));
  }
};
